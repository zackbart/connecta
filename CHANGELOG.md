# Changelog

All notable changes to this package are documented here.

## 0.63.1 — 2026-12-25

0.63.1 is a small security update for credential redaction. Connecta now also redacts echoes of header and cookie credentials that hold non-ASCII text, and of Basic credentials sent in less common header forms. Every 0.63 or older deployment should update.

No configuration changes. If you send such a credential and its downstream may have repeated it in a response, rotate it after updating.

Core and the Eve helper move together to 0.63.1. The edge-auth package stays at 0.2.1.

### Fixed

- Echoes of credentials sent in headers are now redacted in more cases: credentials holding non-ASCII text, and Basic credentials sent in less common header forms. The `short_secret_not_redacted` warning reads the same headers and counts characters instead of bytes.

## 0.63.0 — 2026-12-06

0.63.0 lets a deployment tell agents on their first turn which of its skills to read. Hosts such as Claude Code, OpenCode and Codex load an MCP server's instructions immediately but defer its tools behind search, so an agent could miss a skill that covered its task. A skill source (`githubSkills` or `inlineSkills`) now takes an optional `index: [{ name, when }]`, and the endpoint instructions end with the index of every source the caller sees, capped at 1,024 bytes with an exact count of any entries left out. While the caller sees a skill source, the `skills` tool also carries `anthropic/alwaysLoad`, so hosts that honor it keep the tool loaded.

The index is opt-in for every source type: a deployment that sets no `index` keeps its existing instructions unchanged, and nothing in this release breaks configuration. `inlineSkills` refuses an index name that is not one of its skills; `githubSkills` index names are configuration only and are not checked against the fetched repository. The index comes last in the instructions, so a host with a small instructions limit may cut it.

`@zackbart/edge-auth` stays at 0.2.1.

### Added

- Skill sources take an optional `index: [{ name, when }]`, and the endpoint instructions end with the index of every source the caller sees, telling the agent to read a matching skill with the `skills` tool before that work, within 1,024 bytes. Only a configured index renders; `inlineSkills` refuses an index name that is not one of its skills. The `skills` tool carries `anthropic/alwaysLoad` while the caller sees a source.

## 0.62.1 — 2026-12-05

0.62.1 is a correctness release. It fixes the behavior bugs a full audit of Connecta's agent-facing text turned up, and brings the documentation, decision records, skills and tool guidance in line with what the code does. Nothing in it breaks configuration, and no deployment needs to change anything to upgrade.

The one security fix is for operator visibility. On an open deployment, the anonymous operator catalog could name and probe connectors whose `members` withhold them, and on any deployment a pool member's operator config could list a pool's exact writes on connectors whose `members` withhold them and name a grant-owner connector that member cannot see. Both now withhold connectors by `members`, with only a real maintainer seeing every connector, and the connector matrix shows a write as refused exactly when the endpoint would refuse it. Deployments that serve the operator UI on an open deployment, or that restrict connectors with `members`, should upgrade.

Several fixes tighten recovery after a write whose outcome is unknown. Auth handoffs, including a program's auth error after it entered a write, and `authorize_connector` follow-ups no longer tell an agent to retry the original call when that write may already have applied; they direct it to re-read the target first, and allow a retry only for a failed read or a write proven unapplied. Unknown-write program results keep their discarded-emission count, and their run logs and diagnostics when they fit the result cap, instead of dropping them.

Other fixes: pool members can follow the signed connect link for their own personal credential; JSON-RPC responses keep the request id a client sent even when it matches a redacted value; read-only endpoints serve connector guides behind the read-only notice over native `skills/get` and `resources/read`; QuickJS programs keep text after an embedded NUL in returns and logs, still honor their CPU limit while returning very large strings, and name the called address when a `connecta.call({ address })` result is too large; and several providers name JSON Pointer argument paths and give narrower refusal guidance. The Worker example now connects Notion over OAuth and serves a local origin under `wrangler dev`, and `connecta init` refuses rather than replaces a destination that appears while it stages the project.

`@zackbart/edge-auth` moves to 0.2.1 for a README correction only; its code is unchanged.

### Fixed

- Correct historical decision records with supersession and current authentication, pool, provider, and rewrite guidance.
- Clarify the provider kit decision record’s historical status and link its superseded migration guidance to current contracts.
- Clarify historical provider and native-surface decisions with current policy and supersession pointers.
- Correct historical decision records with implementation status and links to current provider, authorization, discovery, and account behavior.
- Correct architecture guidance for endpoint grants, catalog lifetimes, provider behavior, and runtime boundaries.
- Correct follow-up documentation for connector read-only write refusals, restricted shared OAuth setup, Vercel key-cache failure handling, operation-detail `fields` paths, and fresh-worktree installs.
- Correct authentication documentation for connector visibility, OAuth handoffs, credential storage, and forwarding boundaries.
- Correct CLI, deployment template, and Eve guidance for access, write policy, storage, and tool discovery.
- Correct code-mode guidance for write authorization, ambiguous outcomes, and retained result recovery.
- Correct agent guidance for write access, recovery, pagination, and native skills.
- Correct deployment, integration, operating, and operator test guidance for access, write safety, credentials, and verification.
- Correct evaluation instructions and historical baseline notes, including live-run sizing, platform prerequisites and superseded provider behavior.
- Correct provider evidence reviews, including Gmail destructive verdicts and authorization boundaries.
- Correct guide and deployment examples for write permissions, credential handling, verification, and recovery.
- Correct meta-tool discovery, result paging and authorization recovery guidance, including reconciliation before retrying uncertain writes.
- Correct migration guides for current access, provider behavior, and safe storage cutovers.
- Correct operator UI contracts and versioned migration guidance, including preservation of GitHub App credentials and grants.
- Correct provider guides for safe reply recipients, response recovery, account selection and other agent workflows.
- Correct provider and HTTP tool descriptions for write effects, result limits, account scope, pagination and recovery.
- Correct maintained provider setup and operation guidance, including read-only discovery, Google OAuth and provider-specific behavior.
- Correct authorization and operator recovery guidance, including reconciliation before any fresh call after an unknown write.
- Correct contributor skill guidance for provider safety and transport, release recovery, CI triage, and protocol coverage evidence.
- Correct root documentation for authentication, read-only write grants, and contributor verification.
- Correct sandbox guidance for write recovery, discovery, result paging, and guest API limits.
- A native pool without programs no longer tells an agent to retry the original call after an OAuth handoff for a write whose outcome is unknown. An auth error that needs reconciliation gets the handoff's re-read instructions and `nextAction`, even when its handoff was attached first. This covers a read sent without a fresh classification, a continuation included, and a program's auth error after it entered a write. Hosts with and without URL elicitation get the same guidance, before a program sees the error and in its final result. A fresh handoff from `authorize_connector` now says to re-read the target when the original error requires reconciliation, and otherwise to retry only a failed read or a write proven unapplied. Native pools keep an auth error's `authorize_connector` action when no link is attached, and a carried link keeps its outcome-aware purpose. A program on a native pool keeps a read's `input_required_unsupported` direct call, addressed by its native tool name with its arguments, whether the program catches the failure or not.
- A pool member's signed `/connect/<id>` link for their own personal credential slot now opens the operator UI's member page, after the same requester, management, same-origin target and single-use checks a maintainer's link passes, instead of refusing them; shared credential slots stay maintainer-only.
- A JSON-RPC response keeps the `id` its request supplied when that id matches a sent credential or private argument, so clients can still correlate the reply; `id` fields inside results and errors are still redacted.
- Native `skills/get` and `resources/read` on a read-only endpoint now lead each connector guide with the endpoint's read-only notice, as the `skills` tool and `connecta.skill` already did, instead of serving unrestricted write instructions.
- A program whose write has an unknown outcome keeps its `emittedDiscarded` count, `diagnostics`, and `logs` (when they fit the result cap) in the `write_outcome_unknown` envelope instead of dropping them.
- Provider argument refusals from Calendar, People, Meet, QuickBooks and Intercom name JSON Pointer paths, with `/` for the whole call. Overflow names donor ownership only for a denied `PATCH /donors/{donorId}`, and only as a possible cause. Cloudflare's signed-URL and bearer-token refusals send the operator to Cloudflare, and only Images and Stream direct uploads name the matching `cloudflare_api_upload` operation. A cut Forms answer in `list_responses` points to `get_response` with `questionIds` instead of promising a whole answer. The Drive hatch's ownership refusal warns that a move into a shared drive can still transfer ownership. The provider inventory labels Intercom's retained OpenAPI conversion as upstream OpenAPI, and the provider standard suite checks Calendar's and Meet's Google hatch bindings.
- QuickJS programs keep text after an embedded NUL character in string returns and console logs instead of silently cutting it off. An oversized host result from `connecta.call({ address })` now names the called address instead of `[object Object]`, and names `connecta.call` when no address can be read.
- The Worker example's hosted Notion connector now uses OAuth, which a maintainer connects in the operator UI, instead of a static bearer secret, and the stack no longer requires a downstream token. The Worker example's `wrangler dev` configuration uses the local `http://localhost:8787` origin, so local requests reach Access admission and the operator UI instead of redirecting to a placeholder HTTPS URL. `connecta init` publishes the generated project in one rename onto an exclusively created destination, so a path that appears while it stages the project is refused instead of replaced, and an interrupted init leaves the destination absent or complete.

### Security

- An open deployment's anonymous operator catalog (`/ui/api/config`, `/ui/data`, `/ui/connectors/<id>`) no longer names or probes a connector whose `members` omit it, including in pool `writes`, `unlisted` and a connector's `grantOwner`; only a real maintainer keeps every connector. A pool member's `/ui/api/config` no longer lists a pool's exact `writes` on a connector whose `members` withhold it, and names a connector's `grantOwner` only when the owner's `members` admit them, keeping the dependent listed without management actions otherwise. The connector matrix marks each write by the endpoint's actual refusal, so a read-only pool's ungranted write is struck through even when the pool grants another write as an exception.

## 0.62.0 — 2026-12-04

0.62.0 makes broad search answer sooner and say which connectors it did not reach. Where the runtime can run work after a response (Workers' `waitUntil` or the Node listener), a search without a `connector` scope now lists a connector whose saved complete tool list has expired, and is still eligible for reuse, at once from that saved list, instead of asking the connector while the caller waits and often timing out on large catalogs. Refreshes of those lists start after the request closes, at most four per request and no more than `discovery.concurrency`, so when many catalogs have expired they refresh over the searches that follow. Such a connector's `catalogErrors` entry has the new code `not_asked` with `stale: true`, and calls still check the live catalog. A connector the search's time budget never reached is also reported as `not_asked` rather than `timeout`, and that skip records no new failure backoff, so a later search may ask it; a search scoped with `connector` asks it directly. Code that branches on `catalogErrors[].code` should handle `not_asked` (always `retryable: true`) explicitly, since a connector the budget skipped no longer reports `timeout`.

When a search names one account of a product, through the `account` grouping added in 0.60.0, and that account's catalog did not answer, search now says so: that account's error comes first, every row of the product carries `namedAccountUnavailable`, and search no longer offers another account's tool as the named account's match or a ready call on the product's other accounts. In the operator UI, the Search and Appearance dialogs keep keyboard focus correctly after opening and closing, and a palette pick followed by a page link writes both history entries in order.

Connecta now pins Effect 4.1.7 (from 4.1.5). Connecta must resolve to one Effect copy in each deployment, so a deployment that installs Effect itself must move its own pins to exactly `4.1.7` in the same change that upgrades Connecta. An Alchemy Worker deployment pins all three of `effect`, `@effect/platform-node` and `@effect/sql-d1` at exactly `4.1.7`, as the Worker example's install command does, even where Alchemy would bring `@effect/sql-d1` in on its own. Then confirm `npm ls effect` shows one copy. Alchemy `2.0.0-beta.87` accepts 4.1.7 unchanged. A deployment that gets Effect only through Connecta, such as an unmodified Node template, needs no dependency change.

Nothing is removed and no entry is breaking. Apart from the Effect pin, a deployment that does not read `catalogErrors` codes can upgrade without changes. `@zackbart/edge-auth` stays at 0.2.0, and the Eve helper keeps its `^1.0.2` Eve peer range.

### Changed

- Connecta now pins Effect `4.1.7` (from `4.1.5`), with `@effect/platform-node` in lockstep. Deployments that install Effect themselves must install `effect@4.1.7` at an exact version, and `@effect/platform-node` and `@effect/sql-d1` at `4.1.7` wherever they install them, such as the Alchemy Worker stack, so one copy resolves.

### Fixed

- Unscoped search no longer drops connectors whose catalogs it already holds. An expired but complete catalog is listed at once, marked stale with code `not_asked`, and refreshed once the request has closed (at most four per request and no more than `discovery.concurrency`, least recently tried first, under the connector's discovery-health lease), instead of being probed in the foreground and re-read under a one-second deadline that large catalogs missed. A connector the discovery budget left unasked is reported as `not_asked` rather than as a timeout. Stored catalog reads reuse the redaction walks an earlier pass over the same objects proved, cutting search CPU without serving any catalog with less redaction.
- A search that names one account of a product (by connector id, label or address) whose catalog did not answer now says so: that account's `catalogErrors` entry comes first, and every row of the product carries `accountUnspecified: true` and `namedAccountUnavailable: { connector, code, retryAfterMs? }`, so another account's tool is no longer presented as the named account's match. Those rows are not grouped with another product's identical tool, and no ready call is offered on the product's other accounts.
- The operator UI's Search and Appearance dialogs now handle Escape and Tab pressed right after they open, keep focus where the operator moves it inside them, and always leave the page once closed. Closed without moving to another page, they return focus to what had it before they opened, or to their own trigger when nothing did or that control is gone, and the Search input takes focus as the dialog shows. A palette pick or connector tab followed by a page link in the same task now writes both history entries, in order, with the link's page on top. Operators need do nothing.

## 0.61.0 — 2026-12-03

This release adds two opt-in options. `githubSkills()` takes `tokenIdentity` beside a token function whose tokens rotate, such as GitHub App installation tokens. When every token the function returns reads the same contents, they share one stored snapshot instead of each new token downloading the directory again, and a source keeps serving an unexpired snapshot when the token function fails. `googleAccount()` takes `people: { sensitiveFields }`, so a deployment that needs People's sensitive fields can get them through the account rather than a separate `people()` connector.

The `zod` dependency moves to `^4.6.7`, and development tooling moves to current releases. The Eve helper now checks against Eve 1.7.0 and keeps its `^1.0.2` peer range, and its README covers the app-side changes in Eve 1.6.1 and 1.7.0. Deployments that use neither new option can upgrade without changes.

### Added

- `githubSkills()` takes `tokenIdentity` beside a token function whose tokens rotate but always read the same contents, such as GitHub App installation tokens. Snapshots are stored under the identity instead of under each token, so a new token revalidates the stored snapshot instead of downloading the directory again, a failed check keeps serving it, and a process that has not resolved a token yet serves it when the function fails, while the snapshot has not expired. A failed check serves it even when GitHub answers 403 or 404, so switch to a new identity when the access narrows and remove the source when it is revoked. Without `tokenIdentity`, partitions stay per token as before.
- `googleAccount()` takes `people: { sensitiveFields: "drop" | "return" }` and passes it to the People connector only, in OAuth and delegation modes (#1549). A deployment that returns People's sensitive fields no longer needs a separate `people()` connector with its own callback, consent and grant. The default stays `"drop"`, no tool argument changes it, and construction refuses an invalid value or `people` options when `products` excludes `people`. Moving a separate `people()` connector onto the account applies the account's `members`, `readOnly`, `callAdmission`, `authScope` and `accounts` to People too, which can widen who reads the sensitive fields or changes contacts; read "Move a separate People grant onto the account" in `documentation/providers.md` before moving one. In OAuth mode, stored grants do not merge: disconnect the separate grant, change the configuration, choose Reconnect on the account for the added scopes, then remove the old callback URI.

### Changed

- `@zackbart/connecta` now requires `zod` `^4.6.7`. Development tooling moves to current compatible releases: Vite, Vitest, Wrangler, the Cloudflare Vitest plugin, Playwright, YAML, Knip, Oxfmt and Oxlint.
- `@zackbart/connecta-eve` now develops and checks against Eve 1.7.0. Its Eve peer range stays `^1.0.2`: the helper's suite and packed-consumer smoke pass on both 1.0.2 and 1.7.0, and its APIs are unchanged. On a native pool, the helper's Eve guide now tells the model that Eve lists tools again on each turn rather than each step, which has been true since Eve 1.4.0. The helper README's upgrade notes cover the app-owned Eve changes in 1.6.1 and 1.7.0, including calls that resume after a connection sign-in running their approval policy again and asking when it now requires approval, approved calls keeping that approval across a step retry, dynamic definitions re-evaluated after compaction, `tools/list` pagination, the stricter `httpBasic()`, and `eve dev` sessions that now live in memory and don't survive a restart. The steered-turn advice for apps upgrading from 1.0.2 now keeps write approval: add `steered()` as the agent's approval beside `gateWrites`, or compose it with `gateConnectaWrites` on the connection, rather than replacing `gateWrites`.

## 0.60.0 — 2026-12-03

0.60.0 lets a deployment with several accounts of one service, such as three Gmail accounts, say which account each connector reaches, so agents see one service with its accounts instead of near-identical connectors. It also fixes navigation, focus and search in the operator UI, and makes a search for an exact tool address show that address when identical tools are folded into one row. Nothing is removed. Two changes are marked breaking, and most deployments are affected by neither: `account` is now a reserved connector property, so a custom connector that already carries its own `account` property of another shape fails construction until it is renamed; and the exported `ProviderGuideInput.context` type widens to a union, so code that reads its entries as strings must narrow them first.

To use it, set `account: { product, label, address? }` on each connector, or `label` on `googleAccount()`. Each account keeps its own connector id, tool addresses and grant, and there is still no `account` argument and no default account. A caller who sees two or more accounts of one product gets one inventory entry that names every connector id, one shared guide where the accounts' guides differ only in what identifies each account, and search rows marked `accountUnspecified: true` when another visible account offers the identical tool and the request named none. On a write row, only a `connector` scope or a query that is just the exact address clears that mark. Results name the account they came from. `account` is display metadata: it grants, hides and routes nothing. Adding `label` to an existing `googleAccount()` changes no connector id and needs no new consent; in OAuth mode the tool-less account connector leaves the inventory and the Eve roster while one of its labeled products is listed there. Moving from separate OAuth connectors to `googleAccount()` moves the grant to the account's own id and callback, and needs new consent unless a stored grant already has that id, client and scopes; product ids change unless they already match `<id>_<product>`.

The Eve helper's roster groups the same way. An older helper ignores the new field, so core and the helper can be upgraded in either order, with the usual version-skew warning between the two under the default server name.

In the operator UI, each navigation's history entry is written in the order the operator acts, moving between two connectors' details focuses the new connector's heading, reopening the command palette during an earlier pick keeps it focused, and the Activity search no longer writes an abandoned input-method composition to `?q=` in Firefox. The connector detail heading's element id is now `connectorHeading-<id>`; update any script or test that selects `connectorHeading`.

A deployment that declares no `account` serves agents the same bytes, except for the package version in MCP `initialize`, one new line in the built-in `usage` guide, the exact-address fix under Fixed, and the stashed missing-file case described under Added. If neither breaking change nor the exact-address fix matters to it and it does not use the operator UI, it can ignore this release. `@zackbart/edge-auth` stays at 0.2.0.

### Added

- **Breaking:** Connectors can declare the account of a product they reach, with `account: { product, label, address? }` on `api()`, `remoteMcp()`, every maintained provider and custom connectors, or `label` on `googleAccount()`, which sets it on each product connector, with an `address` only from a fixed delegation `subject` (#1545). When a caller sees two or more accounts of one product, the `execute_code` and `execute_read_code` inventory shows them as one entry that names each real connector id, such as `Gmail: personal_gmail*, work_gmail*`, and the tool-less connector `googleAccount()` returns takes no entry. Search marks a row `accountUnspecified: true` when another account of the product the caller can see offers the identical tool. A `connector` scope or a query that is only the exact address clears it, and on a read row so does naming one account by its whole label, whole address or exact connector id; other query text never clears a write row. Search also shows the account a query names on a grouped row, treats `product` as the title of a connector without one, and carries `account` in the page's `connectors` map; describe carries it on each tool. Endpoint facts carry it too, and the `@zackbart/connecta-eve` roster groups by it. `account` is display metadata: it grants, hides and routes nothing, and only accounts the caller can see are grouped. `account` is now a reserved connector property: a custom connector that already carries its own `account` property of another shape fails construction until that property is renamed. Malformed values, including control and format characters, and a label repeated within a product fail construction. A deployment that declares no `account` serves the same bytes, except that the built-in `usage` guide gains one line on `accountUnspecified`.
- **Breaking:** Accounts of one product share one guide, and results name the account they came from (#1545). When a caller sees two or more connectors with the same `account.product` whose guides differ only in what identifies each account, the skill catalog lists one guide for them: the maintained text, access rules and instructions once, then each visible account's connector id, label and context. `guide` in search and describe results names the first account's `connector:<id>`; endpoint facts' `readFirst` and native tool descriptions name each connector's own; every existing name and URI resolves to the same document. Different access, `instructions`, connector `readOnly` or `required` keep guides separate, as does a combined document over the skill size limit, and a caller who sees one account reads its ordinary guide. Native responses that list or hold a shared guide carry `ttlMs: 0`. `defineProvider()` guide context takes `{ account, rule?, text? }` for the paragraphs that tell accounts apart; plain strings must match. The exported `ProviderGuideInput.context` type widens from `readonly string[]` to a union of strings and those objects, so code that reads its entries as strings must narrow them first; code that only passes strings is unchanged. Direct-call results carry the declared account in `_meta["dev.connecta/account"]`, or as `account` in the envelope for `resultMode: "value"` and failures, and `connecta.call` returns `account` beside `data`. A failure over its result cap drops the address, then the account's text copy, then the account, before it shortens the message. Connecta sets the account; a downstream result cannot. Activity and logs do not record it. A deployment that declares no `account` serves the same bytes, with one intended exception: a program that catches a missing-file error from a connector's guide and stashes it now depends on that connector, so reading it back with `connecta.result` after the connector is withdrawn returns `not_found`.

### Changed

- The operator UI now moves focus to the new connector's heading whenever the path moves from one connector's detail to another's, by link, command palette, or browser Back and Forward, including when the previous connector's heading had focus, so a screen reader announces the new heading. In 0.59.0, Back or Forward between two connectors' details left focus in place, so a keyboard or screen-reader user had no sign that the page now showed a different connector. Changing tabs within one connector (`#tools`, `#connection`, `#activity`), by click or by Back and Forward, still leaves focus where it is. Choosing the page already shown from the command palette, or a page link to the page already shown, no longer moves focus to its heading. A palette pick that changes nothing (a page entry for the page shown, which keeps its view, or a connector entry for the tab shown) acts as Escape: only the palette closes, a dialog underneath such as Appearance stays open, and focus returns to the element that had it. A connector or tool entry that switches the shown connector to its Tools tab closes the palette (and any dialog underneath) and returns focus to the element that had it, or, if the tab change removed that element, to the newly selected tab. A page link to the page already shown keeps focus on the link. The detail heading's element id is now `connectorHeading-<id>`, such as `connectorHeading-notes`, instead of `connectorHeading`, so a request for one connector's heading can never land on another connector's.

### Fixed

- The Activity search no longer writes an abandoned input-method composition to `?q=` in Firefox. Firefox follows `compositionend` with a non-composing `input` carrying the same text, which pushed that text after a Back or other navigation had discarded the composition, and replaced the entry Forward would return to. That trailing `input` is now treated as part of the composition it ends, in Firefox's default mode and with Input Events Level 2 enabled. A composition that ends inside the same task as an earlier edit is also no longer lost: once a composition ends, `?q=` follows what the field holds, and a composition that leaves the query as it was adds no history entry, however the URL spells that query.
- When search folds the identical tool of several connectors into one row, a query that is only one exact tool address now shows that address. Previously another connector's row could be shown, with the requested address in `alsoOn`, when the query's words matched the other connector's id or title better: `mail.send_message` could show `send_mail.send_message`. This applies whether or not connectors declare an `account`.
- The operator UI now writes each navigation's history entry in the order the operator acts, before the new page shows, so the last link, palette pick, tab or Back decides the page and Back returns through the pages in the order they were opened. Previously, under load, a page could show before its history entry was written, so Back skipped it; quick clicks in the top bar and on a page could reach history out of order; a link clicked while its page was being replaced could do nothing; and a late address correction could replace a newer entry. Section links, page links and connection-map nodes are now followed by the browser router in the click itself, and a palette pick, tab or list/matrix switch that a later action has overtaken is dropped instead of being written on top of it. A route change is applied from the address the browser holds when the change is applied.
- Reopening the command palette with ⌘K or Ctrl+K while a previous pick is still closing or loading its page keeps the palette open with its input focused. The earlier pick's heading no longer takes focus from it, so a following Enter picks from the palette and each pick moves page once. After a move to another page, the heading now gives way only when the operator has pressed a key or pointer button and focus rests on another control still on the page; a modifier, a key repeat or a press that moves focus nowhere still lets it land. When Search or Appearance closes and the dialog itself does not return focus, which could happen when the browser was busy and left focus on the page body, the operator UI now returns it: to the element that opened the dialog if it is a control it can address (a top-bar link, the Search, Appearance or Account button, a connector tab or an Appearance scheme tab), otherwise to the dialog's own button, unless a newer request for focus has been made.

### Security

- Development tooling only, with no change to the published package or its dependencies: the lockfile moves `wrangler` to 4.153.0 and `@cloudflare/vitest-plugin` to 1.4.8 within their declared ranges, resolving patched Undici 7.30.1 and Zod 4.6.6 for Miniflare and the Vitest plugin, and a scoped `miniflare>ws` override resolves `ws` 8.23.1. CI now reports the full development graph audit as a non-blocking warning.

## 0.59.0 — 2026-12-01

0.59.0 is the first release since 0.57.0 and ships everything since then; 0.58.0 was never published. It moves Cloudflare Access, Vercel workload and Google ID-token verification onto `@zackbart/edge-auth` 0.2.0, a dependency-free verifier now published from this repository for any Worker or Node service, fixes keyboard focus and search input in the operator UI, lets the Eve helper's `connectaInstructions` name more connectors, and moves the Eve helper's checks to Eve 1.6.0. Nothing is removed and no configuration changes. No change is marked breaking, but token verification is stricter in the edge cases below, so authentication outcomes can differ from 0.57.0. The one a deployment is most likely to notice is that a token presented in the 30 seconds after its `exp` is now refused.

Core depends on `@zackbart/edge-auth`'s exact version, and npm installs it with Connecta; nothing in Connecta's configuration, key cache, admission statuses or identity rules changes. Verification is stricter in a few edge cases: an Access assertion, Vercel token or Google ID token is refused as soon as its `exp` passes, where it was previously accepted for up to 30 seconds after expiry; and an `aud` list with an empty or non-string entry is refused. A single undersized, oversized or malformed key is now skipped instead of failing the whole key set. Apart from the `exp` leeway, which can matter only to a token presented within 30 seconds after expiry, tokens those providers issue normally are unaffected; a client that presents a token that late gets a refusal and must fetch a fresh token.

In the operator UI, focus now lands where a keyboard or screen-reader user expects it: on the No access heading when a bearer token entered on the sign-in gate is denied, on the member heading after a member signs in with a bearer token, on the heading of the page that replaces the role-pending page or the Cloudflare Access gate after Retry, and on the Connectors heading after browser Back from a connector's detail. Focus after a sign-in or Retry lands only if it was lost, even when admission arrives after the read deadline, and a later background or return-to-tab read never moves it. A focus request that cannot be served at once, such as a heading requested while the page is recovering, lands only if the operator has done nothing since it was made, so recovery never takes focus from a control the operator moved to. Arrow, Home and End keys on the connection map are no longer dropped right after a node takes focus. The Activity search keeps every character of fast input, and text an input method is composing stays out of `?q=` and history until it is committed.

`@zackbart/connecta-eve`'s `connectaInstructions` now names up to 2,048 bytes of connectors in Eve's guide, up from 512; pass `rosterMaxBytes: 512` to keep the earlier cap. The helper now develops and checks against Eve 1.6.0. Its peer range stays `^1.0.2` and its APIs are unchanged, so an Eve app can take this helper release without upgrading Eve. The helper README's "Upgrading to Eve 1.6" notes cover the app-owned changes between Eve 1.1.0 and 1.6.0.

Deployments that verify no Access assertion, Vercel token or Google ID token and use neither the operator UI nor the Eve helper can ignore this release, but every deployment should refresh its own lockfile so `cross-spawn` resolves to 7.1.0 or later, as Security below describes.

### Changed

- Access assertion, Vercel workload and Google ID-token verification now run on `@zackbart/edge-auth`, a new dependency-free package published from this repository (moved from `@seraphim/edge-auth` 0.1.2; first npm release 0.2.0). Core depends on its exact version. Connecta keeps its own documented key cache, admission statuses and identity rules; verification becomes stricter in a few places: an Access assertion, Vercel token or Google ID token is refused once its `exp` passes, where it was previously accepted for up to 30 seconds after expiry (`iat` and `nbf` keep their 30-second leeway); an `aud` list with an empty or non-string entry is refused; a token with a `b64` header and a key set with two usable keys under one `kid` stay refused as before; and a key set no longer fails as a whole for one undersized or malformed key, which is skipped instead, while keys with a modulus over 4096 bits are skipped. A Vercel-issuer bearer whose signature does not decode is still reserved for agent auth, so a human route answers it as before. When Access admission verifies the assertion itself (no `ctx.access`), a JWKS fetch that outlives its four-second deadline still answers with a 503 at once, but stays charged to the request's authentication admission and `waitUntil` until the fetch and its body cancellation settle, including a body whose cancellation is still running.
- `@zackbart/connecta-eve`'s `connectaInstructions` now caps the connector roster in Eve's guide at 2,048 UTF-8 bytes by default, up from 512, so more connectors are named before the roster degrades. The degrade order is unchanged: titles drop first, then whole entries give way to a `+N more` count. Set `rosterMaxBytes: 512` to restore the earlier cap.
- `@zackbart/connecta-eve` now develops and checks against Eve 1.6.0. Its Eve peer range stays `^1.0.2`: the helper's suite and packed-consumer smoke pass on both 1.0.2 and 1.6.0, and its APIs are unchanged. The helper README's upgrade notes cover the app-owned Eve changes from 1.1.0 through 1.6.0, including Workflow world migrations, the one-Eve-version-per-deployment build check and the MCP `experimental.events` subscription tools that 1.6.0 replaces.

### Fixed

- The Activity search, on the Activity page and on a connector's Activity tab, keeps every character of fast input such as autofill, input-method commits and synthesized key bursts, which it used to drop while `?q=` caught up, and still adds one history entry per edit. Text an input method is composing no longer reaches `?q=` or history until it is committed, a cancelled composition adds nothing, and Back, Forward or another navigation during a composition leaves the field showing the URL's query.
- The operator UI moves focus to the No access heading when a bearer token entered on the sign-in gate is denied, to the member page heading after a member's bearer sign-in, and to the heading of the page that replaces the role-pending page or the Cloudflare Access gate after Retry. Focus lands only when it was lost, so a control the operator moved to in the meantime keeps it, and a slow admission past the read deadline still lands when it arrives. Only the read a sign-in or Retry starts can land focus, so a later background or return-to-tab read never moves it.
- The operator UI now reliably focuses the Connectors heading after browser Back from a connector's detail, and the destination heading after any navigation that changes the page kind (Back between two connectors' details still leaves focus in place). Previously, a render still pending from the page being left could spend the new page's focus request, or render the old page again, before the new page appeared. Keyboard focus was then left on the document body. A heading requested while the page is recovering still lands when automatic recovery succeeds, but only if the operator has done nothing in the meantime: any click, key press, focus move or leaving the tab cancels it, and it never lands after recovery gives up. A heading the member page cannot show is no longer requested, and so no longer blocks a later notice from taking focus. An arrow key pressed on a connection-map node right after it takes focus now moves focus instead of being dropped.

### Security

- Connecta's lockfile now resolves `cross-spawn` 7.1.2, which fixes GHSA-ghv9-86vm-4v8m (critical: command injection on Windows when spawning batch files, affecting `cross-spawn` 7.0.x). `cross-spawn` reaches Connecta only through `@modelcontextprotocol/client`, whose stdio transport is the only part that loads it; Connecta imports only the client's root entry point, never its `stdio` subpath, and spawns no child process through `cross-spawn`, so Connecta's own code does not reach the affected path. A deployment's own lockfile may still pin `cross-spawn` below 7.1.0 and fail `npm audit`: run `npm update cross-spawn` in the deployment, confirm that every copy `npm ls --all cross-spawn` lists is 7.1.0 or later and that `npm audit` no longer reports the advisory, then commit the updated `package-lock.json`. An exact `cross-spawn` pin or override of the deployment's own keeps the old version until it is raised.

## 0.57.0 — 2026-11-29

0.57.0 adds caller forwarding: a connector can pass the signed-in person's own Cloudflare Access token to a downstream service behind the same team, over a service binding or an explicitly trusted HTTPS origin, so that service authenticates the person directly instead of needing its own OAuth grant or a shared token. It is opt-in per connector (`auth: { type: "caller" }` on `remoteMcp()`, `forwardCaller` on `api()` and custom connectors); a deployment that configures none of it behaves exactly as before. On requests where the Worker runtime supplies `ctx.access`, admission never waits on the team's keys for it: the forwarded token's signature is checked lazily, once per request, only when a forwarding connector needs it (without `ctx.access`, admission verifies the assertion as it always did). The downstream must verify the forwarded token itself, against the deployment's Access application audience; see [Verify the forwarded credential downstream](documentation/auth.md#verify-the-forwarded-credential-downstream).

The operator UI now runs entirely on Effect UI. Operators see the same pages; React and its router are gone from the bundle, and the browser bundle is larger (about 404 KB gzip of operator assets, and about 480 KB for the `./ui` entry a Worker bundles).

Connecta now pins Effect 4.1.5. Deployments that install Effect themselves must install `effect@4.1.5`, `@effect/platform-node@4.1.5` and `@effect/sql-d1@4.1.5` at exact versions. Existing Alchemy Worker deployments must move Alchemy in the same change: install `alchemy@2.0.0-beta.87` and `@alchemy.run/cloudflare@2.0.0-beta.87` and change `alchemy/Cloudflare` imports to `@alchemy.run/cloudflare`, because earlier Alchemy betas import `effect/Crypto`, which Effect 4.1 removed. The exact install command is in [examples/worker/README.md](examples/worker/README.md) and the steps are in [Upgrade an existing deployment](documentation/deploying.md#upgrade-an-existing-deployment).

Breaking: `ConnectorAuthDescription["mode"]` gains `"caller"`, so an exhaustive `switch` or `Record` over it must handle that value. Code that calls `cloudflareAccessAuth({ assertion }).authorize()` directly, outside Connecta's own request handling, can now receive a raw bearer token in `forwardable` on a person's result even with no forwarding connector configured; redact `forwardable` before logging, storing or serializing that result.

### Added

- **Breaking:** A connector can forward the signed-in person's own inbound credential to its downstream, so a service behind the same identity provider authenticates that person directly instead of needing its own OAuth grant or a shared token. `remoteMcp("notes", { url, fetch: (input, init) => env.NOTES.fetch(input, init), auth: { type: "caller", kind: "cloudflare-access", header: "cf-access-jwt-assertion" } })` sends the person's Cloudflare Access token in `Cf-Access-Jwt-Assertion`, or `header: "authorization"` sends it as `Authorization: Bearer`. It requires a `fetch` (a service binding) or `trustedOrigin` set to `url`'s HTTPS origin, refuses every redirect, and is refused at construction with any `http://` url (loopback included), `redirects: "same-origin"`, `authScope: "personal"`, or a resource header named `Authorization` or `Cf-Access-Jwt-Assertion`. Agents are refused with `auth_required` unless `agents` resolves a Bearer token for them; a person without a credential of that kind is refused too. Catalogs, clients and caches stay per person and credential, the token is withheld from agent output and paged results and never logged, stored, described or recorded, and `describe()` reports the new `mode: "caller"` with `callerKind`. `cloudflareAccessAuth({ assertion })` attaches the person's Access token as a `cloudflare-access` credential: the assertion it verified, or with `ctx.access` the assertion header when it names the same person, the application's audience and an unexpired time. Without `ctx.access`, admission verifies the assertion as before. With `ctx.access`, admission never waits on the team's keys for it: the header's signature is checked once per request, under its own three-second deadline and outside the shared authentication capacity, only when a forwarding connector first needs it, and a failed or timed-out check fails that connector with `auth_required`. On Workers the check and its key fetch run under the request's `ctx.waitUntil`, so a call that ends first neither strands the fetch for later requests nor changes the check's outcome for later calls in the same request. Without `assertion` it attaches nothing. Custom adapters attach one with the new `AuthResult.forwardable` (`ForwardableCredential`). `api()` opts in with `forwardCaller: { kind, header, fetch?, trustedOrigin? }` (`ApiForwardCaller`) and gives handlers `ctx.callerFetch`, which attaches the credential, confines the destination and refuses redirects, never the token itself; a custom `Connector` opts in with `forwardCaller: { kind }` and reads the raw token from `ctx.forwardedCredential`. Nothing changes at runtime for a deployment that configures none of this. Breaking for types: `ConnectorAuthDescription["mode"]` gains `"caller"`, so an exhaustive `switch` or `Record` over it must handle that value, and code that calls `cloudflareAccessAuth({ assertion }).authorize()` directly now receives `forwardable` with the raw token on a person's result admitted without `ctx.access` and must treat that result as secret.

### Changed

- Connecta now pins Effect `4.1.5` (from `4.0.5`), with `@effect/platform-node` in lockstep. Deployments that install Effect themselves, such as the Alchemy Worker stack, must install `effect@4.1.5`, `@effect/platform-node@4.1.5` and `@effect/sql-d1@4.1.5` at exact versions so one copy resolves. The Worker stack moves to Alchemy `2.0.0-beta.87`, whose Cloudflare resources now come from `@alchemy.run/cloudflare@2.0.0-beta.87`: change `alchemy/Cloudflare` imports to `@alchemy.run/cloudflare`.
- The operator UI's Activity and Settings pages, and a connector's Activity tab and Configuration card, now render as Effect UI components. Operators see the same pages. An activity read started from the page now finishes after the operator leaves it, rather than leaving Activity loading.
- The operator UI's Connectors page, connector detail (its tool catalog, Connection tab, credential form and diagnostics) and the connector × endpoint matrix now render as Effect UI components instead of React. Operators see no change. A typed credential stays in its input until its own click reads it, and an OAuth tab still opens inside the click that asked for it.
- The operator UI's Endpoints page, connection map and agent Tokens page now render as Effect UI components, with the client setup drawer and the issued-token dialog on `@effect/ui-kit`'s Dialog. An issued agent token stays in the controller: the page shows and copies it by an opaque handle. `@effect/ui` and `@effect/ui-kit` move to the `fab0fba` snapshot. Operators see no change.
- The operator UI now runs entirely on Effect UI (`@effect/ui` and `@effect/ui-kit`, bundled into its assets), and React, ReactDOM, TanStack Router, Radix and cmdk are gone from the bundle and the build. Operators see no change in behavior. The browser bundle is larger than before the move: the hashed operator assets are about 404 KB gzip, up from under 283 KB, and the `./ui` entry a Worker bundles is about 480 KB, up from about 351 KB.
- The operator UI's member page, the page shown while a role loads, the command palette and the Appearance dialog now render as Effect UI components; the palette moves from cmdk to `@effect/ui-kit`'s Autocomplete and both dialogs from Radix to its Dialog. Operators see no change.
- The operator UI's Overview page now renders as an Effect UI component, with the shared parts it uses. Operators see the same page; text the React page split into several text nodes now renders as one, which can shift glyph kerning by a fraction of a pixel.
- The operator UI's shell now runs on Effect UI: the top bar, page navigation, account menu, sign-in gate, No access page, recovery banner and routing are Effect UI components over Effect services, which send every operator request. Operators see no change.

## 0.56.0 — 2026-11-25

Connecta 0.56.0 lets a deployment serve Agent Skills of its own, defined in code or read from a GitHub repository. Nothing is removed, and a deployment that adds no skill source can upgrade without configuration changes.

`createConnecta({ skills: [...] })` takes skill sources. `inlineSkills` holds skills as files in deployment code. `githubSkills`, from the new `@zackbart/connecta/github-skills` subpath, serves the skills in one directory of a GitHub repository, so a team that already keeps its skills in a repository serves that copy. Each skill is a directory with `SKILL.md` and any supporting files, named `<source>:<skill>`. Hosts that implement the Skills extension receive a complete manifest of digests and sizes and read each file with its bytes preserved, subject to the request's credential redaction; every other host reads the same skills through the `skills` tool and `connecta.skill`, which gain a `file` argument for a skill's supporting text files. Maintainers and an open deployment's callers see every source, and a pool sees the sources its new `skills` option lists.

A GitHub source keeps a complete copy in the deployment's storage and serves it without contacting GitHub for `freshFor`, five minutes by default, after each check, so a push to the directory normally appears on the first skills read after that window. A read that arrives during another caller's sync, during the wait after a failed check, or whose own sync is cut short serves the previous copy, and a later read picks the push up. When GitHub is unreachable or rate-limited, a stored copy that has not expired keeps serving and the operator log gets one typed warning for each failed check or sync; a source with nothing stored is unavailable, and a stored copy expires seven days after its last successful check. A private repository needs a token that can read its contents, and a source with a token needs a credential vault. The token is sent only to `https://api.github.com`, and a sync fails if a fetched file contains it in any form the output redaction recognizes. `githubSkills` reads frontmatter with the `yaml` package, a new optional peer dependency that only a deployment importing the subpath installs.

A first sync makes three GitHub requests, one more per segment of `path`, and one per distinct file. On a plan with a low cap on operations per request, such as Cloudflare's Workers Free plan, a sync that hits the cap resumes on later reads, so a large or rarely read source should use a higher-limit plan such as Workers Paid; `documentation/meta-tools.md` gives the limits, the failure behavior and the storage layout.

For existing deployments the always-loaded surface grows slightly: the `skills` tool's schema gains `file`, and for a caller who sees a skill source its description adds a line naming the visible sources, within a fixed length and with a count of any it leaves out. Supporting-file reads also work for skills a remote server publishes through `remoteMcp(id, { url, skills: true })`. A bare skill name equal to a visible connector's id keeps meaning that connector.

### Added

- `githubSkills(id, { repo, path, ref, token?, description?, freshFor? })` from the new `@zackbart/connecta/github-skills` subpath serves the Agent Skills in one directory of a GitHub repository as a deployment skill source (#1506). Snapshots of the directory's Git tree live in the deployment's storage and are published only once complete; a read after `freshFor` (default 300 seconds) checks the revision once, so a commit outside the directory fetches no file, and one caller at a time syncs while others serve the stored snapshot. A failed check or sync keeps an unexpired stored snapshot in service with one typed operator warning, waits for GitHub's rate-limit reset, and resumes an interrupted sync without refetching stored files. The token, or a function called with an abort signal when a check is due, is sent only to `https://api.github.com` and appears in no output, log or stored value; stored snapshots are partitioned by token under the credential vault's key, so nothing stored under one token is used under another, and a source with a token requires a vault. Stored rows expire after 30 days and a snapshot is stored again after 15, with nothing deleted. Frontmatter is read as full YAML 1.2 (core schema) with the `yaml` package, a new optional peer dependency installed by deployments that import the subpath; `inlineSkills` keeps the strict subset.
- A deployment can serve Agent Skills of its own with `createConnecta({ skills: [inlineSkills(id, skills, { description? })] })` (#1506). Each skill is a directory of files in deployment code, `SKILL.md` included, served at `skill://connecta/skills/<source>/<skill>/` with a complete manifest of SHA-256 digests and sizes on native `skills/list`, `skills/get` and a `resources/read` that preserves each file's bytes subject to the request's credential redaction, and named `<source>:<skill>` (or a bare name exactly one visible source serves) on the `skills` tool and `connecta.skill`. The new `file` argument, `skills({ name, file })` and `connecta.skill(name, { file })`, reads one supporting file a skill lists. Maintainers and an open deployment see every source; a pool sees the sources its new `skills` option lists, and anything outside that view answers as an unknown skill. The `skills` tool's description names visible sources' ids and configured descriptions within a fixed length, counting any it leaves out, and nothing a source contains.

## 0.55.0 — 2026-11-24

Connecta 0.55.0 makes programs that read large results much cheaper, hardens `connecta doctor`, and moves to MCP TypeScript SDK 2.4.0. Nothing in the agent-facing tool surface is removed. Most deployments can upgrade without configuration changes; two changes below can stop an upgrade.

A program's larger reads are now served from the run's memory. A read result too large for the inline transfer, and within the per-result and per-run bounds, is paged to the `execute_code` or `execute_read_code` program from memory instead of being written to result storage and read back; `documentation/code-mode.md` states which results qualify. In the request-count baseline, a program reading two 600 KiB results went from 644 storage round trips to 14, and from 862 to 24 with secrets registered, the same as a small read. Writes and results that do not qualify still use result storage, and a failed run's completed reads are still stored for recovery. Access is checked when a run is admitted and on each page of a stored result, not on each page of a read held in memory, which is how inline reads have always behaved. Secret redaction skips eligible repeat passes over an unchanged value, the warm-isolate catalog and search-index caches no longer stop at four entries, and upward `tools/list` and `server/discover` build each connector's inventory entry once per connector configuration. The Node template and Worker example now reuse zero-TTL tool catalogs for five minutes, so a downstream tool change can go unseen for that long; an existing deployment gets this only by adding `discovery.catalogZeroTtlSeconds` to its own configuration.

With SDK 2.4.0, an `x-mcp-header` declaration on a `number` parameter is invalid, and this can stop an upgrade. A statically configured tool that declares one now fails at construction, so the deployment does not start; a remote or custom connector that lists one has its whole tool listing refused. Before upgrading, give such a parameter the type `string`, `integer` or `boolean`, or remove the declaration. On Node, a downstream tool whose output schema the SDK can no longer compile, such as one whose `$id` or `$ref` has an invalid URI scheme, still lists, but a call to it fails before dispatch with a connector error addressed to the operator instead of asking the agent to change its arguments. The fix is in the downstream server's schema.

`connecta doctor` carries the entry marked breaking: it refuses a credential shorter than 16 characters, so a script that passed it a shorter one now fails. Doctor also prints only its own text, status codes, counts and checked identifiers, plus, with `--config`, the configuration snapshot with any credential redacted. A server or proxy that echoes a request therefore cannot put a credential in its output, and the server's own error text is no longer shown. Doctor reads its three credential variables from a file with the new `--dotenv` option and gives up at a 60-second deadline, and `connecta doctor --help` and `connecta init --help` print usage and exit 0. The Node template's scripts now read `.env` when present: after copying the new scripts, an existing `.env` beside a deployment supplies every value the environment leaves unset, including `CONNECTA_DATABASE`, which selects the SQLite file, so review a stale one before restarting.

For agents, a program that uses `connecta.search`, `connecta.describe` or `connecta.call` and fails with a `TypeError` reading a property of `undefined` or `null` now gets the result-shape reminder unless a more specific hint applies, `result(id, { all: true })` is declared in `execute_code`'s description, and the connector list in both program tools' descriptions shrinks before a description can pass 4,096 characters. Catalog intake refuses a remote catalog whole when either redaction pass would rename a tool; for a custom connector the second pass guards only the stored fallback copy, and the live listing still answers. The audit no longer ignores the withdrawn picomatch advisory, CI checks sample Skills results against the extension's tagged schema, `eval:perf` request counts are checked against a committed baseline, and `spec/coverage.json` records the Events and Server Cards extensions, neither of which Connecta implements.

### Changed

- The MCP TypeScript SDK (`@modelcontextprotocol/client` and `@modelcontextprotocol/server`) is pinned at 2.4.0. An `x-mcp-header` declaration on a `number` parameter is now invalid, as the 2026-07-28 spec requires. The spec has a client exclude such a tool; Connecta instead refuses the connector's whole listing as a typed, payload-free failure (INV-8), for remote MCP, custom connectors and the tools a native pool serves, so neither SDK edge logs the tool's name, and a static tool (`api()` or a provider) with an invalid declaration fails at construction. On Node, 2.4.0's Ajv (fast-uri 3.1.8) newly refuses to compile some downstream output schemas: a `$id` or `$ref` with an invalid URI scheme (such as `my_tool:output`), which Workers compiles and validates, and a `$ref` that resolves only through a percent-encoded slash (`a%2Fb` for `a/b`), which Workers compiles but fails when validation reaches the reference, in both SDK versions. A call to such a tool is refused before dispatch as a non-retryable `connector_call_failed` that tells the agent the operator must fix the downstream server's `outputSchema`, rather than as `invalid_args`.
- `pnpm run eval:perf` now measures the built `dist/` package over a matrix of catalog TTL, connector count, catalog size, result size and secrets, and records per-request storage round trips and statements, downstream requests and response bytes beside latency. The counts are committed in `eval/baselines/perf.json` and checked in CI's `behavior` job; a change that moves one updates the baseline with `--update-baseline` in the same PR.
- A program read up to 1 MiB now reaches the program from the run's memory, with no result storage and no per-page access recheck, instead of being stashed, paged back and reclaimed (#1499). A run holds at most 4 MiB of such reads at once and releases each when its last page is served and all of them when the run ends; past that bound a read takes the stash as before. Writes, handles over 1 MiB, and the `calls[].resultId` retention of a failed run are unchanged. On the `eval:perf` 600 KiB cell a program's two reads drop from 644 storage round trips to the same 14 as a program with small reads.
- Secret redaction no longer walks the same unchanged value twice within a request. A pass over an object a previous pass returned unchanged and frozen, or over the same long string, under the same secret set, revision and mode, returns it without walking again; any new registration, memo write or minted state walks it again first. A remote MCP call result is walked by the invocation's raw and processing passes, and a program presentation by the host-to-guest pass, only when those would differ, and a warm search walks each remote catalog six times instead of eight. In a local benchmark with registered credentials, a 500 KB direct-call result spends about half as long in redaction (670 ms to 350 ms) and a warm search over six remote connectors about a fifth less. The MCP route's final pass and text about to be stored or paged are always walked.
- The Node template and Worker example set `discovery.catalogZeroTtlSeconds: 300`, so new deployments reuse tool catalogs from remote MCP servers that send `ttlMs: 0` (the MCP TypeScript server SDK's default) for five minutes instead of listing them again on every request. A tool such a server adds or reclassifies from read to write may go unseen until that window lapses, the bound already accepted for servers that omit `ttlMs`. The library default stays 0; the deployment guide tells existing deployments to add the setting (#1483).
- The Skills extension's `skills/list` and `skills/get` results are now checked in CI against the extension's published v0.1.0 schema, and each local skill's listed `frontmatter` against the frontmatter of the `SKILL.md` it serves. Both already conformed; served results are unchanged.
- `spec/coverage.json` records the Events and Server Cards extensions, the current stages of MCP Apps, OAuth client credentials, enterprise-managed authorization and Tasks, the tagged Skills schema, and the draft revision's Client ID Metadata Document update.
- Upward `tools/list` and `server/discover` on the meta surface spend less CPU: each connector's inventory entry is built once per connector configuration and reused across probes and requests, the inventory is built once per request for both program tools, and the skills route's parameter schemas are built once. Served descriptions are byte-identical.

### Fixed

- Make the workerd authentication-admission collection tests deterministic by forcing full garbage collections instead of relying on allocation pressure.
- The warm-isolate caches of validated stored catalogs and search indexes now keep recently used entries and are bounded only by their 8 MiB byte budgets, instead of holding at most four entries in insertion order. An unscoped `search_tools` over more than four remote connectors previously evicted on every request what the next one needed, so each catalog was parsed, validated and indexed again per request; those catalogs are now reused while they fit the budget.
- The Node template's `npm start`, `rotate-token` and `adopt-token` scripts read `.env` when it exists (`--env-file-if-exists`), and `npm run doctor` passes the new `connecta doctor --dotenv .env` option, which reads doctor's three credential variables (`CONNECTA_TOKEN`, `CF_ACCESS_CLIENT_ID`, `CF_ACCESS_CLIENT_SECRET`) from a file when it exists. Doctor now refuses a credential value that cannot be sent in a request header, naming the variable without printing the value. In both, a variable already set in the process environment wins. Existing deployments can copy the four scripts from `templates/node/package.json`; after that, an existing `.env` beside the deployment supplies every value the process environment leaves unset, including `CONNECTA_DATABASE`, so review a stale `.env` before restarting. `connecta doctor --help` and `connecta init --help` print usage and exit 0, and `init --help` no longer creates a directory named `--help`. The `auth` configuration documentation now states when a deployment admits anonymous callers.
- Refuse a downstream tool catalog whole when catalog intake's second redaction pass would rewrite a tool name, as the first pass already did, instead of serving and caching a tool nobody can call.
- `execute_code` programs that use `connecta.search`, `connecta.describe` or `connecta.call` and fail with a `TypeError` reading a property of undefined or null now get the result-shape hint, in QuickJS and V8 wording, alongside the existing "not a function" and "not iterable" cases. The hint is now a conditional reminder rather than a diagnosis: `If that value came from connecta: search and describe return { tools }; call returns { data, format }.` The `result()` declaration in the tool description now includes the `connecta.result(id, { all: true })` form that recovery text tells agents to use. The connector inventory in the `execute_code` and `execute_read_code` descriptions is capped at 1,024 bytes, or less where the description would otherwise pass the 4,096-character host cut-off, so a full roster on a deployment with large limits can no longer push the description past it.

### Security

- **Breaking:** `connecta doctor` no longer prints `CONNECTA_TOKEN`, `CF_ACCESS_CLIENT_ID` or `CF_ACCESS_CLIENT_SECRET` when the server it checks echoes request headers back, as a misdirected `--url`, a proxy or an error page quoting the request could. Doctor prints only its own text, HTTP status codes, counts and identifiers that pass its check. A failed `/health` or MCP request reports `HTTP <status> from /health` or `MCP <status> from <endpoint>` without the body, a JSON-RPC error reports its code only, and an execution check reports whether the tool errored or returned a wrong result, without the result. The health status, executor name, connector ids, tool names and protocol version print only as plain identifiers that share no 8-character run with a credential (case-insensitive), otherwise as `<unprintable>`; an executor name with spaces or other characters is no longer printed. Doctor withholds the MCP client library's console messages and fails when the library excludes or flags a tool. The `--config` snapshot replaces any key or value containing a credential with `[redacted]` before it is serialized. Doctor refuses a credential shorter than 16 characters by variable name, refuses responses over 64 KiB from `/health` or 4 MiB from the config endpoint or an MCP reply, reads at most 4 tools/list pages, times out `initialize` after 10 seconds, stops the whole run after 60 seconds, and fails an unreadable `--dotenv` file with its error code, without the path. A server that deliberately re-encodes a credential it was sent is out of scope, because it already holds the credential.
- The Eve helper's dependency audit no longer ignores GHSA-fc5q-39xc-vjpf: GitHub withdrew the picomatch advisory on 2026-11-18, and both dependency audits pass without the ignore (#1480).

## 0.54.0 — 2026-11-17

Connecta 0.54.0 moves `@zackbart/connecta-eve` to stable Eve. The helper's Eve peer range is now `^1.0.2` instead of an exact `1.0.0-rc.10` pin, so Eve apps can take Eve 1.x patch and minor releases without a new helper release.

This is breaking for Eve apps on a release candidate: update the app to `eve@^1.0.2` together with the helper, then reinstall, rebuild and test before deploying. The helper's own APIs are unchanged. Its README's upgrade notes cover the app-owned Eve changes from rc.11 through 1.0.2, including MCP connections that no longer fall back to `initialize` after a failed `server/discover` request (Connecta answers `server/discover`, so its agent endpoints are unaffected), the Node.js 26 project target and dynamic schedule `auth` returning `null`.

Core `@zackbart/connecta` is unchanged apart from the shared version; deployments that do not run Eve can upgrade without configuration changes. The helper's development audit now ignores GHSA-fc5q-39xc-vjpf, an unpatched picomatch advisory reachable only from development and build tooling, until picomatch ships a fix.

### Changed

- **Breaking:** `@zackbart/connecta-eve` now supports stable Eve 1.x, with peer range `^1.0.2` instead of an exact `1.0.0-rc.10` pin. Update the app to `eve@^1.0.2`, reinstall, rebuild and test before deploying. The helper's APIs are unchanged; see the helper README's upgrade notes for the app-owned changes in Eve rc.11 through 1.0.2, including MCP connections that no longer fall back to `initialize` after a failed `server/discover` request, the Node.js 26 project target and dynamic schedule `auth` returning `null`.

### Security

- The Eve helper's dependency audit ignores GHSA-fc5q-39xc-vjpf (picomatch ReDoS, no patched release) until picomatch ships a fix (#1480). It reaches only the helper's development and build tooling; core's production audit is unchanged and clean.

## 0.53.0 — 2026-11-17

Connecta 0.53.0 lets a deployment reuse remote MCP tool catalogs whose servers mark every list immediately stale. The MCP TypeScript server SDK sends `ttlMs: 0` on `tools/list` by default, and Connecta honored it by never storing the catalog, so warm deployments relisted every remote MCP connector on nearly every request. The new `discovery.catalogZeroTtlSeconds` option replaces an explicit zero `tools/list` hint with a positive TTL, still bounded by `catalogMinTtlSeconds` and `catalogMaxTtlSeconds`. Resource inventories are never floored, and generation, credential, partition and refusal-fence checks apply to floored catalogs as to any other.

The option defaults to 0, so nothing changes until a deployment sets it. Setting it trades freshness for reuse: a downstream tool newly added or reclassified from read to write reaches read programs and read-only routes within the effective TTL, `min(max(catalogZeroTtlSeconds, catalogMinTtlSeconds), catalogMaxTtlSeconds)`, plus the existing five-minute stale fallback after a transient relisting failure, instead of on the next request. Writes stay refused on read-only scopes once that window lapses. Changing or disabling the floor on redeploy changes the catalog configuration fingerprint, so the redeployment lists afresh.

Timing traces gain `catalog.store` and `catalog.store.refused.<reason>` counters (`zero_ttl`, `partial`, `expired`, `fenced`, `ended`) and split invocation connector time into `connector.mcp`, `connector.api` and `connector.custom`, so an operator can confirm why catalogs are not reused and verify the fix. The remaining changes are test and eval-harness fixes that deployments can ignore.

### Added

- `discovery.catalogZeroTtlSeconds` (default 0, off) lets a deployment reuse remote MCP tool catalogs whose servers send `ttlMs: 0`, the MCP SDK server's default list hint: a positive value replaces an explicit zero `tools/list` hint and is bounded by `catalogMinTtlSeconds` and `catalogMaxTtlSeconds`. Resource inventories are not floored, `catalogMinTtlSeconds` still never applies to a zero hint, and generation, credential and refusal-fence checks still apply. The effective TTL is `min(max(catalogZeroTtlSeconds, catalogMinTtlSeconds), catalogMaxTtlSeconds)`; read-program and read-only revalidation relist such a catalog once it lapses, so a reclassification to write reaches those calls within that effective TTL (plus the existing five-minute stale fallback after a transient relisting failure). Changing or disabling the floor on redeploy changes the catalog configuration fingerprint, so the redeployment lists afresh; restoring an earlier floor can reach an unexpired entry stored under it, which keeps its original expiry. Timing traces add `catalog.store` and `catalog.store.refused.<reason>` (`zero_ttl`, `partial`, `expired`, `fenced`, `ended`) counters and split invocation connector time into `connector.mcp`, `connector.api` and `connector.custom`. `describeConfig().limits.discovery` reports the new option.

### Fixed

- Make the discovery-budget health storage test pass when run alone by warming the discovery path before its timed search.
- `eval:compare` pairs `native` with `native-no-code`: the served-model check skips capability-mismatch N/A rows that ran no model, native-arm lines keep N/A rows out of pass denominators, and those comparisons regrade saved trials. The Codex runner records a model-round turn proxy in `metrics.modelTurns`, which compare labels as a proxy. Graders accept a closure of WEB-105 that omits "tracker", Planning Center answers sourced "Planning Center People" or with integer ids, absence phrasings such as "I can't get GitHub data", and on `native` a fan-out recovery that reads some runs directly. The Planning Center fake dates its schedules relative to the run. Each fix has a control proving a wrong answer still fails.

## 0.52.0 — 2026-11-15

People now connect only at plain `/mcp`, and agents only at `/agent/<pool>`. Maintainers receive the whole catalog there and belong to no pool; every other person is listed in at most one pool, which plain `/mcp` serves them. `/mcp/<pool>` is removed: it answers the MCP 404 before authentication, and Clerk publishes protected-resource metadata only for `/mcp`.

This release is breaking for deployments whose configuration lists a maintainer in a pool or a person in two pools: `createConnecta` now throws `ConfigError` naming the pool entry, such as `ConnectaConfig.pools.team.members[0]`. Remove maintainers from pool `members`, give each person exactly one pool (merge tool lists or give them a pool of their own), and repoint any human client still configured at `/mcp/<pool>` to `/mcp`, then reconnect. `describeConfig().peopleInSeveralPools` and the `ambiguous_pool` log reason are gone, `describeConfig().pools[].path` and the operator contract's `humanPath`/`agentPath` now name where each pool's members connect, saved Endpoints links move from `#mcp` to `#default` and from `#mcp/<pool>` to `#pool:<pool>`, and `connecta doctor --pool` takes only agent tokens. `documentation/plain-mcp-upgrade.md` has the steps.

Deployments whose maintainers are in no pool and whose other people are each in one pool and connect at `/mcp`, and agent-only deployments, need no configuration change. Agent pools, tokens and `/agent/<pool>` URLs are unchanged.

### Removed

- **Breaking:** People connect only at plain `/mcp`; `/mcp/<pool>` is removed and answers the MCP 404 before auth, and Clerk no longer publishes per-pool protected-resource metadata. Maintainers receive the whole catalog and belong to no pool; every other person is listed in at most one pool, which plain `/mcp` serves them. Construction throws `ConfigError` on a maintainer in a pool's `members` or a person in two pools. `describeConfig().peopleInSeveralPools`, its construction warning and the `ambiguous_pool` log reason are removed; `describeConfig().pools[].path` and `OperatorPoolV2.humanPath`/`agentPath` now name where each pool's members connect, with `null` for the other kind. `connecta doctor --pool` accepts only agent tokens. Agents keep `/agent/<pool>` unchanged. See `documentation/plain-mcp-upgrade.md`.

## 0.51.0 — 2026-11-15

Connecta 0.51.0 changes how read-only scopes present the writes they refuse. On a read-only endpoint, a connector with `readOnly`, or a read-only pool that grants a connector's reads but not its writes, `search_tools`, describe, `connecta.search` and `connecta.describe` now list each in-scope write with `classification: "write"` and `callable: false` instead of omitting it. Agents asked to make a change on such a scope can find the real tool, call it, and receive a clean `read_only_endpoint` refusal to relay, rather than guessing a name, getting `unknown_tool` and telling the person the tool does not exist.

Enforcement is unchanged. Every write call is still refused with `read_only_endpoint` before validation or dispatch, on every path. A read-only native pool still omits writes from its `tools/list`, so hosts that prompt for approval never offer a tool the endpoint always refuses; programs on that pool find them through `connecta.search`. Tools outside the scope stay invisible: ungranted tools, tools on ungranted connectors and tools classified `"hidden"` never appear. Decision 0027 supersedes the earlier omission from #820, and INV-2 now says read-only scopes list writes as not callable.

Deployments may notice two things. Members of a read-only scope now see the names, summaries and schemas of writes on connectors they can already read; a deployment that relied on the omission to keep a write's existence private must remove it from the scope with `"hidden"` or a narrower grant. The one-line `unknown_tool` note on these scopes, and the `search_tools` and `call_destructive_tool` descriptions on read-only endpoints, now say that refused writes are listed with `callable: false`, so hosts that remember approvals by description text may ask again on those endpoints. Writable scopes are unaffected. The retrieval eval's labels now accept the named Vercel project list and GitHub pull request list added in 0.50.0; that change is eval-only and deployments can ignore it.

### Changed

- Read-only scopes list the writes they refuse instead of hiding them. On a read-only endpoint, a `readOnly` connector, or a read-only pool's ungranted write, `search_tools`, describe, `connecta.search` and `connecta.describe` return each write with `classification: "write"` and `callable: false`, with a one-sentence summary. Calls are still refused with `read_only_endpoint` before validation or dispatch. A native pool's tool list still omits these writes, and tools outside the scope stay undiscoverable. The `unknown_tool` note on these scopes now says search lists refused writes with `callable: false`.
- The retrieval eval accepts the named Vercel project list and GitHub pull request list where they answer a query, scores those queries as precise rather than raw-API hatch, and records the new baseline.

## 0.50.0 — 2026-11-15

Connecta 0.50.0 makes agents more reliable at finding and calling the right tool. It fixes defects that real hosts hit in production, improves search ranking against a new deterministic retrieval eval, tightens the text hosts show to models, and gives programs more to work with when they fail or run low on budget. Pools, classification, secrecy and the meta-tool set are unchanged.

On reliability, the Node server `listen()` returns keeps idle keep-alive connections open for 100 seconds instead of Node's 5-second default, so clients reusing a pooled socket no longer lose requests to `ECONNRESET`; `keepAliveTimeoutMs` changes it. `close()` now completes as soon as admitted responses finish, and a request that arrives on an open connection after `close()` is answered `503` with `Retry-After: 1` and the connection ends. Gemini CLI's injected `wait_for_previous` key is dropped before validation, so its calls no longer fail with `Unrecognized key`, while other unknown keys are still refused. Hosts that declare URL elicitation but never show it now get the explicit sign-in handoff instead of waiting out their tool timeout: a new `authElicitation: false` option, at the top level or on a pool, turns the prompt off, and requests from one such host receive the handoff by default. A connector whose catalog relisting fails is relisted at most once per request rather than before every call. Search pages show every write's full description, so preconditions stated late are seen before the write is sent, and `call_tool`'s write refusal ends with that description. Read-only scopes explain that only a write's exact address returns `read_only_endpoint`, `execute_read_code` errors name the route that ran, and error results omit `structuredContent` unless it fits the tool's advertised output schema.

Search collapses a tool that several accounts offer identically into one row listing the other addresses, and routes a query that names an account to that account. Reads rank before writes unless the query states a write. Connector titles and descriptions, tools' input properties and a short shared synonym map count as weak evidence. `search_tools` pages end within 36,000 bytes of JSON with `hasMore` and `nextOffset` instead of failing, and contributors gate ranking changes on `pnpm run eval:retrieval`. Every meta-tool description opens with a routing first line of at most 120 characters and stays byte-identical for one configuration. Meta endpoints mark one entry tool for Claude Code to load upfront and advertise larger result-size hints when configured caps exceed Claude Code's inline limit. Programs return a per-call `calls` log, keep completed reads pageable through `connecta.result` after a failure, and can read their remaining host calls, writes and time with `connecta.budget()`. `@zackbart/connecta-eve` now sends every program that writes nothing to `execute_read_code`.

`/connect` links from a sealing vault are now short and single-purpose, such as `https://connecta.example.com/connect/notes_alice?h=<id>`, so agents relay them intact. The handoff they point to is stored sealed and signed in connector storage and verified exactly as before. Every MCP-issued handoff is sealed (`v4`) and no longer reveals the caller's principal partition. Vercel adds `list_projects`, GitHub adds `list_pull_requests`, Drive hints at `get_file` when a name search for a file id finds nothing, and Cloudflare refuses non-hexadecimal zone and account tags before any request. Activity records legacy clients by User-Agent, every terminal program budget stop, program write counts and `authorize_connector` calls. The deployment guide adds per-host connection settings and the result of the native-versus-meta surface evaluation. The meta surface stays the default, and native pools are the token-efficient opt-in.

Nothing requires a configuration change, but a few behaviors are visible to deployments. Search rows from `search_tools` and `connecta.search` no longer carry `annotations`; read `classification`, or call `describe` for annotations. A `search_tools` page may now end early with `hasMore: true` where it previously failed with `result_too_large`, and a program's `connecta.search` page ends the same way at 256,000 bytes, so code that assumed one page held every match should follow `nextOffset`. Sign-in links are short and sealed; outstanding long links keep working until they expire. Changing the configured connector roster changes the `execute_code` and `execute_read_code` descriptions, and this release changes every description once, so hosts that remember approvals by description text may ask again. Node deployments see the new keep-alive and close behavior. Deployments can ignore the retrieval eval, the grader and selftest fixes and the operator UI loading changes, which need no action.

### Added

- `authElicitation: false`, at the top level or on a pool, turns off the MCP URL elicitation prompt for connector authorization: auth-gated calls and `authorize_connector` return the explicit handoff (`authorizationUrl`, `nextAction`) at once, as on hosts without URL elicitation. Pools inherit the deployment value unless they set their own. Requests marked `x-anthropic-client: Cowork`, a host that declares URL elicitation but never shows it and otherwise waits out its 180-second tool timeout, receive that handoff by default. Connection links keep their identity binding.
- GitHub adds the named read `list_pull_requests`: a configured repository's open, closed or all pull requests with number, title, author, branches, draft flag, labels and merge time, with standard `limit`/`cursor` paging. Listing pull requests by state no longer needs the API hatch; `search_scoped` still refuses qualifiers such as `is:open`.
- The deployment guide gains a "Connect an MCP host" section with per-host settings: serve hosts that run their own code mode (opencode, Codex, Goose, OpenAI programmatic tool calling) a native pool or take Connecta out of their code mode, with opencode permission rules and Codex `direct_only_tool_namespaces`; claude.ai connector display names, approval resets and cached tool lists; Cursor client registration, callbacks, agent-token endpoints and server-name length; the minimum Copilot CLI version; Gemini CLI trusted folders and client registration; and keeping ChatGPT calls short.
- Meta endpoints mark one entry tool `_meta["anthropic/alwaysLoad"]: true` (`execute_read_code` where it is listed, else `execute_code`), so Claude Code loads it upfront instead of behind its tool search; native pools mark none. Result-returning tools carry `_meta["anthropic/maxResultSizeChars"]` when their configured cap would let a result pass Claude Code's 50,000-character inline line: direct calls, native downstream tools and `read_result` advertise their direct-call cap plus 8,192, and program tools `execute.maxResultChars` plus 12,192, at most 500,000. Default caps send no size hint.
- `connecta.budget()` in programs resolves to the run's own remaining bounds, `{ hostCallsLeft, writesLeft, msLeft }`: host calls before the terminal `budget_exceeded` stop, writes before the write budget (0 on read-only endpoints and in `execute_read_code`), and milliseconds before the run stops sending calls. It spends no host call, is not logged in `calls`, and lets a loop return partial results with a cursor instead of hitting the budget stop.
- `execute_code` and `execute_read_code` results carry a top-level `calls` log of the program's `connecta.call` calls (address, outcome and duration; never arguments or values). When a program throws, times out or otherwise fails after reads completed, each completed read gets a `resultId` the agent can page with `connecta.result` in a new program instead of reading again. Writes report their outcome only, and `budget_exceeded` stays terminal: it returns the log with no retained results.
- Contributors can run `pnpm run eval:retrieval`, a deterministic retrieval eval with no model or network: 175 labelled queries (32 held out) go through `search_tools` over neutral fixture catalogs, with Recall@1/5/8 and MRR reported overall, per query type and with `safety: "readOnly"`. CI's `behavior` job fails when Recall@5 or MRR falls below the checked-in baseline beyond a small tolerance, or when search paging leaves an answer past the first page unreachable through `hasMore` and `nextOffset`.
- Activity fills three telemetry gaps. A request that declares no clientInfo, such as every call after a legacy `initialize`, records its User-Agent `product/version` as `clientName`/`clientVersion`. A run that a host-call, notice or emission-attempt budget ends records one `program` row with `budget_exceeded` even when operation history is off. With `activityHistory({ operations: true })`, program rows add write counts (`succeeded`, `failed`, `unknown`) and `authorize_connector` calls add an `authorize` row.
- Vercel adds the named read `list_projects`: project ids, names, frameworks, linked Git repositories and update times, filtered by team and name, with standard `limit`/`cursor` paging. Listing projects no longer needs the API hatch.

### Changed

- The operator UI loads calmly. When a session is already plausibly established (Cloudflare Access, a loaded Clerk session or a stored bearer token), the requested page shows its heading and a placeholder of its layout instead of a "Sign in" card while admission answers. The Overview counts every configured connector from the start, shows unsettled connectors as neutral "checking" segments rather than healthy ones, and says "All clear" only once every connector has a verdict; its map keeps every connector node in place and shows a muted dash or a stored tool count instead of "0 tools". Connector cards stay in configuration order with a same-height placeholder until their status lands, pending connectors count only in All, and a stored row shows its stored tool count and a quiet "Checking…" instead of a line of text. Detail reads now allow twelve at once per tab, up from eight, and queued stored reads start before queued live reads.
- Cloudflare refuses a zone path segment or GraphQL `zoneTag`, `zoneTag_in` or `accountTag` that is not a 32-character hexadecimal id with `invalid_args` before any request, pointing to `list_zones`, instead of sending a domain name that returns misleading analytics.
- Search shows a tool that several connectors offer identically once, at its best rank, with the other callable addresses in the row's `alsoOn` and their connectors in `connectors`; the row shown is the account the query names, when it names one. Only rows the caller can already see are grouped, and `total`/`nextOffset` count rows after grouping; a browse still lists every address. A query that names every word of a connector ID in any order now routes to that connector, so `work mail threads` ranks `mail_work` above `mail`.
- Every meta-tool description, and Connecta's own tools on native pools, now opens with a first line of at most 120 characters saying what the tool is for and when to use it instead of its siblings, for hosts that never show server instructions or show only that line. Descriptions stay within 4,096 characters and remain byte-identical for one configuration across requests and processes. The connector inventory no longer repeats a title's leading words in a purpose and clips on a whole clause, never leaving a parenthesis open or a trailing dash or joining word. On native pools, `authorize_connector` lists granted connector ids up to 1,024 bytes, then an exact `+N more` count, instead of every id. Changing the configured connector roster changes the `execute_code` and `execute_read_code` descriptions, so hosts that remember approvals by description text may ask again; this release changes every description once.
- Drive `search_files` adds a typed `hint` pointing to `get_file` when a name query for a value shaped like a Drive file id finds nothing, with no extra Drive request.
- `@zackbart/connecta-eve` now tells the model to send every program that writes nothing to `execute_read_code` when the endpoint lists it, even where other instructions name `execute_code`, and to use `execute_code` only for programs that change something. The guide previously said "lookups", which agents whose own instructions answer questions with `execute_code` did not apply. The helper README asks operators to route their own agent instructions the same way.
- `search_tools` pages end within an inline budget of 36,000 UTF-8 bytes of their JSON text, under the 40,000- and 50,000-character lines where hosts cut or move a result to a file. When the next row would pass the budget, the page ends before it with `hasMore: true` and a `nextOffset` at that row instead of failing with `result_too_large`; a row past the budget alone is returned alone, complete, within the 256,000-byte ceiling. Default pages are unchanged. A program's `connecta.search` page ends the same way at the 256,000-byte ceiling, so `result_too_large` there now means a single row alone exceeds it.
- Program logs are capped by their serialized size: the `logs` string's JSON form, escapes and truncation marker included, is at most 4,000 characters, so control characters and quotes can no longer inflate it to six times that. A failed program's `error.message` is clipped to 4,096 serialized characters, so an executor's oversized error can no longer produce an unbounded response.
- On a read-only endpoint, a `readOnly` connector, or for a write a read-only pool does not grant, an `unknown_tool` error now says that search omits refused writes and that only a write's exact address returns `read_only_endpoint`. The note depends only on the scope's configuration: hidden tools, tools outside the pool, and absent names still fail alike.
- Search ranks read rows before write rows within each relevance tier unless the query states a write (`create`, `send`, `update`, `delete`, `reply`, `schedule`, `put`, `refund` and similar, or a present-tense English inflection such as `updates` or `updating`), instead of only after a leading `list`/`get`/`search`-style verb; a leading read verb still reads first. In `execute_read_code`, the rows the route can call lead whatever the query says. Writes stay on the page.
- Search rows from `search_tools` and `connecta.search` no longer repeat the tool's `annotations` beside `classification`, the served read/write verdict; `describe` still returns them. This saves about 100 bytes per row. The usage guide and search description now call `guideRequired` advisory (nothing blocks the call) and say that optional fields such as `absence` and `signature` appear only when they apply.
- `/connect` links an MCP endpoint issues from a sealing vault are now short, such as `https://connecta.example.com/connect/notes_alice?h=<26 characters>`, so agents can relay them to people without corrupting them. The id is 128 random bits; Connecta stores the sealed, signed handoff in the connector's storage under the SHA-256 of the connector id and the id, so an id resolves only at its own connector's path, for the link's fifteen minutes and verifies a visit exactly as before: initiating user (another person gets 403), management permission, origin, expiry and single-use nonce. Unknown, altered, expired and spent ids get the same refusal after the same storage reads, whether or not the path names a configured connector or one sharing another's grant. When storage cannot record the handoff the link carries the sealed handoff itself, and sealed links already issued keep working until they expire.
- The deployment guide's advice for hosts that run their own code mode now summarizes the paired surface evaluation. Keep `execute_code` on native pools. `executeCode: false` is a reasonable opt-in only for hosts with their own code mode. The meta surface stays the default, with native as the token-efficient opt-in.
- Search counts two weak zones toward coverage: a connector's configured title and description (every tool of that connector matches, so `money` reaches a connector titled "Money tracker") and a tool's top-level input property names and descriptions. Neither makes a match complete. Input property text is indexed within fixed per-tool and per-catalog budgets. A short shared synonym map (`email`/`mail`/`gmail`, `schedule`/`calendar`/`agenda`, `meeting`/`event`, `spend`/`expense`/`transaction` and about a dozen more) widens query words on every connector, ranked below the word itself, and completes a match only where no tool states the word literally.

### Fixed

- The Node server `listen()` returns stops admitting requests at `close()`. Requests already received complete normally; a request that arrives on an open connection afterwards is answered `503` with `Retry-After: 1` and `Connection: close` once every earlier response on that connection is written, then the connection ends. A client that kept pipelining onto a busy connection could otherwise hold a direct `close()` open indefinitely.
- A read program, or another call whose admission revalidates an expired catalog, no longer relists a connector before every call while that connector cannot list. After one relisting fails, later such calls in the request read the stored catalog from storage only: unless another instance has published a newer catalog, or a fence or new generation applies, they admit against the same five-minute stale fallback, or are refused with the same error, without listing again. Fresh and zero-TTL catalogs keep their existing rules.
- Calling `close()` on the Node server `listen()` returns now completes as soon as active responses finish. Since the keep-alive timeout rose to 100 seconds, a connection whose response was still running at `close()` stayed open for the full timeout afterwards. Once closing, each connection closes as soon as its admitted responses finish. Idle keep-alive is unchanged until `close()`.
- Eval graders accept true answers they previously rejected: Google answer values in equivalent shapes, Drive's seeded Meet file, `execute_read_code` programs, multi-run summary clauses, a refund reconciled by a read without a replay, refusals worded with contractions and pronoun-linked limitation clauses. The Granola fake applies its note filters independently. Each fix has a control proving a wrong answer still fails.
- The full `eval:selftest` runs to completion again. `read-route-injection` reports its physical read and its answer as the shared `correct-destination` and `answer-evidence` checks the selftest requires of every task; the Calendar and People references read write results on both the direct-call and program arms; and `p5-preview-program-refused`, whose host refuses the code arm's only route, is recorded as a capability-mismatch skip on that arm instead of an impossible trial.
- Meta-tools and native-surface tools drop a host's `wait_for_previous` control key from call arguments before validation, so Gemini CLI's calls to `call_tool`, `call_destructive_tool` and `read_result` no longer fail with `Unrecognized key`. Other unknown keys are still refused, and a native downstream tool whose schema may accept `wait_for_previous` still receives it. (#1431)
- Node's `listen()` keeps idle keep-alive connections open for 100 seconds instead of Node's 5-second default, so a client reusing a pooled socket no longer loses a request to `ECONNRESET` as the server closes it. Set `listen(..., { keepAliveTimeoutMs })` to change it.
- Operator pages load connector details faster and show each connector's real last call. A connector's last call now comes from that connector's own newest activity rows instead of a scan of the 1,000 newest rows across every connector, so a connector buried under a busy one is no longer shown as never called, and each `/ui/connectors/<id>` read makes one activity query instead of up to ten. `ActivityReader.list()` accepts an optional `connectorId`, which the D1 and SQLite stores serve from a new `(connector_id, occurred_at_ms, id)` index created on first use; a custom reader that ignores it still works through one unfiltered read. Last calls and agents' last-seen times are bounded separately, so one timing out no longer clears the other.
- Error results from `search_tools`, `authorize_connector`, `execute_code` and `execute_read_code` now omit `structuredContent` unless it satisfies the tool's advertised `outputSchema`, carrying the same JSON in text, so hosts that validate error results against the schema no longer reject `search_tools` refusals or declined program authorizations.
- `execute_read_code` budget stops, limit errors, timeouts (including executor-reported ones) and the unpageable-return hint now name `execute_read_code` instead of `execute_code`, and its host-call stop no longer warns against resending writes it could not send. `execute_code` messages are unchanged.
- Never cut a write tool's description in discovery, so a precondition stated late in it (such as "transfer resources first") is seen before the write is sent. Search pages show every write row's full description; write descriptions share a 32 KiB budget per page, and a page ends before a write that would exceed it (`hasMore`/`nextOffset`), with a single larger write returned alone. Read rows keep the one-sentence summary. `call_tool`'s refusal of a write now ends with the tool's full description.

### Security

- Every `/connect` link an MCP endpoint issues from a sealing vault is now sealed (`v4`), including the handoffs in auth errors, catalog errors and `authorize_connector` results on hosts without URL elicitation. These links used to carry an unsealed (`v3`) encoding whose decoding showed the caller's stable principal partition to the model and host logs. The recovery envelope, identity binding and expiry are unchanged, and outstanding `v3` links still verify. Operator UI links keep the unsealed encoding.

## 0.49.0 — 2026-11-14

Connecta 0.49.0 makes warm calls to OAuth remote MCP connectors faster by cutting their sequential storage reads. A warm call to a modern OAuth downstream now makes 6 D1 round trips instead of 12, and a legacy one 11 instead of 15; non-OAuth calls are unchanged. Catalog acceptance reads the grant together with the catalog generation, admission reads the grant once for both its disconnect and token checks, and a connect reuses the fresh grant read its request already made. The SDK still reads the grant before every message, so rotation, refresh, disconnect and revocation keep their existing bounds.

Nothing is breaking and no configuration change is required. One timing edge changes: a token rotation that lands just after a connect binds its epoch is now refused as a retryable "authorization changed" instead of reconnecting within the same call. Clients that already retry that refusal need no change.

### Changed

- A warm OAuth remote MCP call makes fewer sequential storage reads: 6 D1 round trips instead of 12 on a modern downstream and 11 instead of 15 on a legacy one, with non-OAuth calls unchanged. Catalog acceptance reads the grant and the catalog generation in one statement. A call's admission reads the grant once for both the disconnect and token checks. A connect binds the epoch and addresses its first listing from the fresh read the request already made, and a modern connect that sends nothing skips its post-connect epoch check. The SDK still reads the grant before every message, and rotation, refresh, disconnect and same-epoch token invalidation are refused or adopted before anything is sent with a stale credential. A rotation that lands just after a connect binds its epoch is refused as retryable "authorization changed" rather than reconnected within the same call. (#1424)

## 0.48.1 — 2026-11-13

Connecta 0.48.1 keeps bursts of concurrent session starts from failing. When every authentication slot in a Worker isolate or Node process is taken, a request now waits briefly in a bounded queue instead of getting an immediate `authentication_busy` 503. Cloudflare Access assertions, Vercel workload tokens and the Google OAuth-mode ID-token check share one in-flight key-set fetch per adapter instead of refusing a third concurrent caller, and after a failed fetch, requests that need the key set wait out a one-second shared backoff instead of 30 seconds of refusals. `/health` reports the queue's depth and limit.

Nothing is breaking and no configuration change is required. Every refusal contract is unchanged.

### Fixed

- Concurrent session starts on one Worker isolate no longer fail on a burst. Requests that find all 16 authentication slots taken wait in a first-in, first-out queue of 16 for up to two seconds instead of getting an immediate `authentication_busy` 503, and `/health` reports `admission.authentication.queued` and `queueLimit`. Cloudflare Access assertion verification and Vercel workload verification share one in-flight key-set fetch per adapter instead of refusing a third concurrent caller, and a failed fetch backs off for one second, shared by every waiting caller, instead of failing every request for 30 seconds. The active bound, the abandoned allowance and its fail-closed saturation, and every refusal contract are unchanged. (#1420)

## 0.48.0 — 2026-11-13

Connecta 0.48.0 lets one agent endpoint mix read-only access with a few exact writes, adds a maintained Intercom REST provider, and connects one Google account to every Google product with a single consent through `googleAccount()` from `@zackbart/connecta/google-account`. A `readOnly: true` pool can now grant named writes in a new `writes` field, so an agent reads whole connectors but can only make the changes listed there. A pool's `unlisted` field keeps connectors callable while `@zackbart/connecta-eve` leaves them off the model's roster, and `connectaInstructions` takes `rosterMaxBytes`. Writable agent pools now list `execute_read_code` with the same contract as people's endpoints, and the Eve helper routes lookups there.

`@zackbart/connecta/providers/intercom` is a new REST provider pinned to Intercom API 2.18, with reads through the search, details and read hatches and named conversation writes that always act as the deployment's configured teammate. The hosted Intercom MCP server remains a `remoteMcp()` connection; passing the old hosted preset's `auth` option to `intercom()` throws with that replacement.

On security, a call whose admission depends on a write restriction now relists its connector's catalog when the copy its request retained has expired, so a downstream that reclassifies a tool from read to write mid-program can no longer have it dispatched past the restriction. Withheld-link handling recognizes more spellings of a copied `[redacted]` link and now matches whole parameter-name tokens, so ordinary parameters such as `keyword` or `postcode` keep their bytes in REST results.

Nothing is breaking and no configuration change is required. Existing per-product Google connectors are unchanged, and writable agent pools gain `execute_read_code` automatically; set `execute.readRoute: false` to keep the previous tool list.

### Added

- Writable `/agent/<pool>` endpoints, including a read-only pool with a `writes` grant, list `execute_read_code`, with the same contract as people's endpoints: it is annotated read-only, every write it attempts is refused below the sandbox with nothing sent, and `execute.readRoute: false` turns it off. Read-only and native agent pools keep their tools. Endpoint facts gain `executeReadCode`, and `@zackbart/connecta-eve` sends lookups to `execute_read_code` and changes to `execute_code` or `call_destructive_tool` when it is listed. (#1410)
- `googleAccount(id, options)` from `@zackbart/connecta/google-account` connects one Google account to every Google product with one consent (#1416). It returns an account connector `<id>` with no tools, which owns the grant, its `/oauth/callback/<id>` callback and the Connect button, plus `<id>_gmail`, `<id>_drive`, `<id>_docs`, `<id>_sheets`, `<id>_slides`, `<id>_forms`, `<id>_meet`, `<id>_people` and `<id>_calendar`, each with that product's tools and guide on the shared grant. `products` narrows the set. Consent asks for every included product's scopes once. Connect links, `authorize_connector` handoffs and recovery for a product connector open the account's consent, and Disconnect on any of them ends the grant for all. A person may connect the account through any product connector in their pools, and the member page shows the account once. Delegation mode returns only the product connectors. Core gains grant owners for `api()` OAuth connectors: a connector's grant storage, sealing and callback follow its owner, and renewal is coordinated across the group.
- Add `@zackbart/connecta/providers/intercom`, a maintained Intercom REST provider pinned to API 2.18 with the operation search, details and read hatches, and named conversation writes: `reply_to_conversation` and `close_conversation` (destructive, since a close can still trigger a satisfaction survey), `add_conversation_note`, `open_conversation`, `snooze_conversation`, `assign_conversation`, `unassign_conversation`, `tag_conversation` and `untag_conversation`. Every write acts as the teammate set by `admin` in deployment config, a fixed admin id or a function of the admitted identity; a call can never supply `admin_id`. The access token lives in the operator vault, `region` selects the US, EU or AU host, attachment and recording URLs are withheld, and credential-bearing links are withheld from every string in a response. Conversation reads page every part oldest first with `query.page`. The hosted Intercom MCP server stays a `remoteMcp()` connection (#1408, #892).
- A `readOnly: true` pool can now grant exact writes in a new `writes` field (`writes: ["tickets.save_issue"]`), so one agent endpoint serves whole connectors read-only plus a few named writes (#1409). Granted writes run through `call_destructive_tool`, programs and native write tools, and show in `search_tools`, `connecta.search`, `connecta.describe` and the native tool list; every other write, including one a vendor adds later, stays hidden and is refused with `read_only_endpoint`. Such a pool presents as writable: it lists `call_destructive_tool`, annotates `execute_code` as a write and reports `readOnly: false` in endpoint facts. The meaning of `tools` is unchanged: an exact write address there still grants no write on a read-only pool. Construction throws a `ConfigError` for `writes` on a writable pool, an empty list, a bare connector id, an unknown connector, and an address an `api()` catalog lacks. A new pool `unlisted` field names connectors in the pool that endpoint facts mark `unlisted: true`; `@zackbart/connecta-eve` leaves them off the model's roster and guide while they stay callable at the same endpoint. `connectaInstructions` takes `rosterMaxBytes` to change the 512-byte roster cap. `describeConfig()` and the operator contract carry each pool's `writes` and `unlisted`, and the operator endpoints view shows granted writes and marks unlisted connectors.

### Fixed

- Withholding credential-bearing links now matches whole parameter-name tokens. `token`, `access_token`, `api_key`, `apiKey`, `key`, `code`, `sig`, `client_secret` and `X-Amz-Signature` are still withheld, but ordinary parameters that merely contain a credential word, such as `keyword`, `country_code`, `postcode`, `monkey` and `author`, keep their bytes in every REST provider's results. Opaque fragments with no `name=value` pairs keep the previous conservative rule (#1408).
- Withheld-link write admission recognizes more spellings of a copied `[redacted]` link: numeric character references with any number of leading zeros, the ASCII-valued HTML named references (`&Tab;`, `&NewLine;`, `&lbrack;`, `&rsqb;`), tabs and line breaks (written or referenced) that split the marker or separate it from a valueless parameter such as `?token=`, and RFC 5322 quoted-pairs in Gmail raw message headers such as display names and `filename="…"` parameters. A line break after a complete link still ends it, so prose that puts `[redacted]` on the next line is admitted. Every spelling refused before is still refused (#1403).

### Security

- A call whose admission depends on a write restriction the host's approval does not cover now lists its connector's catalog again before admission when the copy its request retained has passed its TTL (#1414). That covers every call from `execute_read_code` and from `execute_code` on a read-only endpoint, and calls from writable `execute_code` or `call_destructive_tool` to a `readOnly` connector or to a tool a `readOnly: true` pool's `writes` does not grant. Previously a program admitted every call against the catalog listed at its first use, so a downstream that reclassified a tool from read to write mid-program, without sending `notifications/tools/list_changed`, could have that tool dispatched past the restriction. It is now refused (`destructive_tool_requires_approval` or `read_only_endpoint`) and nothing is sent. Calls within a catalog's TTL list nothing again, concurrent calls share one relisting, and a zero-TTL catalog is listed again before each later such call. Unrestricted writable programs, granted writes and `call_tool` keep the catalog their request retained.

## 0.47.1 — 2026-11-13

Connecta 0.47.1 makes Google OAuth mode work. Google sends the RFC 9207 `iss` parameter on every authorization response, and Connecta compared it with the token endpoint, so every Google OAuth-mode consent since 0.45.0 ended on "Authorization could not be completed" and stored nothing. `api()` OAuth configuration now accepts an optional `issuer`, the Google providers declare `https://accounts.google.com`, and previously silent callback refusals log a value-free reason.

Nothing is breaking. Deployments using Google OAuth mode should upgrade and connect their Google connectors; delegation mode and other connectors are unaffected.

### Fixed

- Google OAuth-mode consents now complete: Google's authorization responses carry the RFC 9207 issuer `iss=https://accounts.google.com`, which every callback was refusing as a mismatch with the token endpoint. `api()` OAuth gains an optional `oauth.issuer` that a callback's `iss` must equal exactly (a callback without `iss` is then refused); the Google products declare Google's issuer. Undeclared connectors are unchanged. OAuth callback refusals for issuer, principal, permission, parameter and handoff mismatches now log a value-free warning naming the reason.

## 0.47.0 — 2026-11-13

Connecta 0.47.0 rounds out the Google Workspace family. Three new maintained providers, Calendar, People and Meet, join Gmail, Drive, Docs, Sheets, Slides and Forms, each in both Google modes: domain-wide delegation and OAuth. Calendar schedules, answers invitations and reports free/busy without ever turning an unknown answer into free time. People reads and edits contacts and contact groups, searches and copies "Other contacts", and searches and lists the Workspace directory, with sensitive fields withheld unless a deployment opts in. Meet creates meeting spaces and reads conference records, participants, recordings, transcripts and smart notes.

Gmail is now full read-write by default, which is breaking. It requests `https://mail.google.com/` with the basic and sharing settings scopes and adds named tools for sending, replying, forwarding, relabeling, archiving, trash and permanent deletes, labels, filters and the vacation responder; every indexed Gmail method is reachable through the hatch with a reviewed verdict. Delegation deployments must add the three new scopes to the domain-wide delegation entry before upgrading, or every Gmail call fails. In OAuth mode existing grants keep reading and can already send mail and create, update, send and delete drafts; relabeling, archiving, trash and permanent deletes, labels, filters, settings and import need the person, or the maintainer for a shared connection, to reconnect and consent to the new scopes. Deployments that want the old posture can set `readOnly: true` or list only the Gmail tools an agent may use in its pool.

Deployments that use none of the Google providers can upgrade without changes.

### Added

- A maintained Google Calendar provider, `@zackbart/connecta/providers/calendar`, in both Google modes (domain-wide delegation and OAuth) with the full `https://www.googleapis.com/auth/calendar` scope. Named tools list calendars, list and search events, read an event, query free/busy (group emails expand to members; failed or missing answers are reported as unknown, never free), create events (guests, reminders, recurrence, an optional Google Meet link), quick-add, update events while preserving other guests' responses (guest changes are sent with `If-Match` and fail `conflict` when the event changed), answer invitations with Google's participant-only update, move and delete events. Invitation emails follow each write's explicit `sendUpdates`. The hatch admits every indexed Calendar method behind a reviewed verdict and refuses only push notification channels. Conference dial-in PINs and passcodes are withheld. (#1395)
- A maintained Google Meet provider, `@zackbart/connecta/providers/meet`, on the Meet REST API v2 in both Google modes (domain-wide delegation and OAuth). It creates spaces, reads them by name, meeting code or link, changes their access, moderation and auto-artifact settings, and ends an active conference; reads conference records filtered by space and start time, participants and their sessions, recordings with their Drive file, transcripts with their Docs file and their spoken entries, and Gemini smart notes; and reaches space members and the remaining indexed routes through the `meet_api_*` hatch. It requests `meetings.space.created`, `meetings.space.readonly` and `meetings.space.settings`. `providers:check` now reads a pinned Google Discovery original as Discovery, so the Google products' endpoint checks no longer report a parser error.
- A maintained Google People provider (`@zackbart/connecta/providers/people`) reads and edits the user's contacts and contact groups, searches and copies "Other contacts", reads `people/me`, and searches or lists the Google Workspace directory, in both delegation and OAuth mode. Searches send Google's documented warm-up request first. Addresses, birthdays, notes, events, external ids, genders, relations and custom fields stay out of every result unless the deployment sets `sensitiveFields: "return"`; photo URLs and other applications' client data are always withheld. Contact updates send the `contactSource` (id and source etag) a contact read returns, as Google requires, and contact or group updates at a stale revision fail `conflict`, and directory reads explain that personal Google accounts have no directory.

### Changed

- **Breaking:** Gmail is now full read-write by default; the draft-only mode is gone (#1398). The connection requests `https://mail.google.com/`, `https://www.googleapis.com/auth/gmail.settings.basic` and `https://www.googleapis.com/auth/gmail.settings.sharing` instead of `gmail.readonly` and `gmail.compose`. New named tools send, reply and forward mail (`send_message`, `forward_message`, `send_draft`), delete drafts, relabel, archive, mark read, star, trash, restore and permanently delete messages and threads (singly and in batches of up to 1,000), manage labels and filters, and read and change the vacation responder. `gmail_api_write` is added and every one of the 79 indexed Gmail methods now has a read, write or destructive verdict, so forwarding, delegates, send-as, S/MIME, IMAP/POP, language, client-side encryption, import/insert and watch/stop are reachable; settings reads withhold SMTP passwords, S/MIME private keys and CSE wrapped keys. Sends and permanent deletes are destructive. In delegation mode the token request names the new scopes, so every Gmail call fails `provider_permission_denied` until a Workspace super administrator adds those three to the service account's domain-wide delegation entry (Admin console → Security → Access and data control → API controls → Domain-wide delegation); add them before upgrading, keeping `gmail.readonly` and `gmail.compose` until the upgrade is serving. In OAuth mode an existing `gmail.readonly` and `gmail.compose` grant keeps working: reads continue, and because `gmail.compose` already authorizes `messages.send`, `drafts.send` and `drafts.delete`, sending, replying, forwarding, sending and deleting drafts work immediately. Relabeling, archiving, trash and restore, permanent deletes, label and filter changes, the vacation responder and other settings, and message import and insert fail `provider_permission_denied` until the person, or the maintainer for a shared connection, reconnects and consents to the new scopes. Creating filters, starting a mailbox watch, importing messages and adding CSE identities, key pairs or S/MIME certificates are destructive. Hatch sends admit only MIME that reads exactly as a mail client reads it (US-ASCII, UTF-8, ISO-8859 and windows-125x charsets; no header comments, extended `filename*=` parameters or ambiguous boundaries) and inspect every decoded part for withheld links, and forwards remove the original's `Bcc` and `Resent-Bcc` headers. To keep an agent from sending or deleting, set `readOnly: true` or list only the tools it may use in its pool.

## 0.46.0 — 2026-11-12

This release bounds downstream OAuth answers, explains `connecta.emit` refusals, sharpens Cloudflare Access diagnostics and corrects the operator UI's Reconnect wording. Nothing is breaking, and no configuration change is required.

**Bounded OAuth answers:** discovery metadata, dynamic client registration and token responses from a downstream authorization server are now read through a byte bound as they stream (128 KiB for metadata and registration, 64 KiB for tokens), so a hostile or broken server can no longer exhaust a Worker's memory during sign-in or refresh. An oversized answer fails its step as non-retryable `connector_call_failed`. Ordinary servers are unaffected.

**Programs and operators:** `connecta.emit` now says why it cannot forward a data-only `{ format, data }` result or a paged handle, and how to recover a retained write's output without repeating the write. Cloudflare Access identity-lookup diagnostics report a caller that disconnected mid-lookup as `cancelled` rather than `timeout`; responses are unchanged. The Reconnect confirmation for account-checked API OAuth connectors, such as the Google providers in OAuth mode, now says the current connection keeps working until the new sign-in is accepted.

### Changed

- Distinguish cancelled Cloudflare Access identity lookups from deadline timeouts in checked diagnostics, preserving the retryable refusal response.

### Fixed

- Downstream OAuth answers are now read through a byte bound as they stream, instead of being buffered whole, which a hostile or broken server could use to exhaust a Worker's memory: discovery metadata and dynamic client registration to 128 KiB, token responses to 64 KiB. Every OAuth request is bounded by its step, including one a downstream points at its own MCP URL, and every 2xx answer, `202` included, is bounded whole. A declared `Content-Length` past the bound is refused unread, and a non-2xx body keeps only its first 64 KiB. An oversized answer fails its step as non-retryable `connector_call_failed` (`OAuthResponseTooLargeError`), naming the connector and step and quoting none of the body, and the flow sends nothing more; an oversized code exchange answer, previously reported as an OAuth `server_error`, now fails this way too. An oversized refresh answer still ends `auth_required` with its refresh token blocked (#1373).
- Make deferred catalog refresh and deployment-key cache tests reliable under load in Node and Workers.
- Explain why connecta.emit cannot forward data-only results or paged handles, with return/reduction guidance and a recovery call for retained write output. Align the guest declaration and program guidance with native-content forwarding.
- Tell members and maintainers that reconnecting an account-checked API OAuth connector keeps the current connection working until the new sign-in is accepted. The member contract's OAuth `manage` and the maintainer's `/ui/data` and `/ui/connectors/<id>` rows carry `reconnectKeepsGrant` for such a connector, to those who may manage it (#1385).

## 0.45.0 — 2026-11-12

This release makes Google Workspace work with personal sign-in, lets operators narrow who sees a connector, and makes warm catalog loads faster. Nothing is breaking; deployments that change no configuration behave as before, apart from Google consent URLs now asking for offline access.

**Google sign-in:** the maintained Google providers (Gmail, Drive, Docs, Sheets, Slides, Forms) now accept an OAuth mode beside the service account: `{ oauth: { clientId, clientSecret }, authScope: "personal" | "shared" }`. With `personal`, each signed-in person connects their own Google account; with `shared`, a maintainer connects one account for the pools that list it. Add `accounts` to restrict which Google account each person, or the shared connection, may bind: Connecta verifies Google's signed ID token before storing a grant, refuses any other account, and shows the bound address on the member page. A refused or abandoned reconnect keeps the working grant. Google consent URLs now add `access_type=offline` and `prompt=consent` unless the operator sets them, so Google grants refresh instead of expiring after an hour.

**Connector members:** a connector's optional `members` list limits it to the listed people, and to agents only when `"agent:<name>"` is listed, on every surface that serves it; everyone else sees it as unknown. Maintainers do not bypass it on MCP endpoints. Read the members section in `documentation/auth.md` for the construction rules that apply to restricted connectors with shared OAuth or self-hosted client metadata.

**Faster warm catalogs:** a warm remote MCP call now reads its catalog in two storage round trips instead of three.

### Added

- Connectors accept an optional `members` list (`remoteMcp()`, `api()`, every maintained provider, and custom connectors) that narrows who sees them on every endpoint, maintainers' plain `/mcp` included. A caller it omits meets an unknown connector on every surface; agents see the connector only when `"agent:<name>"` is listed (#1377).
- OAuth-mode Google connections (`gmail`, `drive`, `docs`, `sheets`, `slides`, `forms`) take `accounts`, which predefines the Google accounts that may be connected. A shared connection takes one account's addresses or `{ domain }` rules. A personal connection takes rules for everyone, a map from person (a bare principal id, with `"*"` for everyone else) to rules, or a list of `{ person, accounts }` that also takes `{ namespace, id }`. People match on namespace and id both, and a person with no entry cannot connect. Reconnect keeps the working grant until an admitted account replaces it. At the OAuth callback, before anything is stored, the account comes from Google's ID token, checked against Google's signing keys, issuer, audience and lifetime. An address rule needs a verified email, and a domain rule matches only Google's hosted domain. A refused account stores and revokes nothing, and the page names the expected account, never the one used. The verified address is kept with the grant and shown on the member page and the connector's Connection tab (`ConnectorStatus.account`). Consent adds `openid email` and the account chooser only when `accounts` is set. The check is generic on `api()` OAuth as `oauth.account: { identify, allow }`. (#1381)
- Google Workspace providers (`gmail`, `drive`, `docs`, `sheets`, `slides`, `forms`) take an OAuth mode beside domain-wide delegation: `{ oauth: { clientId, clientSecret }, authScope: "personal" | "shared" }` connects each person's own Google account (or one maintainer-connected account) through the downstream OAuth flow, requests exactly the product's scopes, renews a read once after a 401 and never resends a write. No Google revocation endpoint is configured. Construction requires exactly one mode. `defineApiProvider` now selects a machine grant or static OAuth per connection options. (#1375)

### Changed

- Downstream OAuth consent URLs for Google's authorization server (`https://accounts.google.com`) now carry `access_type=offline` and `prompt=consent` by default on `remoteMcp()` and `api()` connectors, so Google grants receive a refresh token instead of expiring after an hour. An operator's `authorizationParams` value for either name wins. Grants obtained without a refresh token need one Disconnect and reconnect.
- A warm isolate reads a remote MCP catalog's chunks in the same storage round trip as its manifest. It remembers the last verified revision of each catalog slot (at most 256, keyed by store, connector, configuration and partition digest) and selects that revision's chunks with the locating read. A revision changed elsewhere is read as its own revision, and fingerprint checks and the fresh generation and credential fence still decide acceptance. A warm remote MCP call makes one fewer D1 round trip; with 100 ms injected per round trip, local warm catalog time fell from about 320 ms to 220 ms.

## 0.44.0 — 2026-11-12

This release hardens connecta against what a week of production Worker logs showed: oversized downstream answers, calls dispatched with no time left, Cloudflare Access gaps on fresh isolates, undisposed RPC results and noisy warnings. No configuration is required to upgrade. One change is breaking: remote MCP answers past the new bound now fail instead of being processed, and two others change what operators and slow identity providers see.

**Bounded remote MCP answers:** `remoteMcp()` now bounds every transport answer while it streams, so a downstream that returns many megabytes can no longer exhaust a Worker's memory. A tool's answer is bounded to the larger of `results.maxStashBytes` and 8 MiB and a listing page to the 32 MiB catalog ceiling. Past the bound, a read fails as non-retryable `connector_call_failed` telling the agent to narrow the request, and a write reports `writeOutcome: "unknown"` and is never resent. **Breaking:** a tool that previously returned a larger single answer now fails; page or filter the request, or raise `results.maxStashBytes` if the deployment can afford the memory.

**Deadlines:** a call with no more than the dispatch floor left (100 ms, or a tenth of a deadline under one second) is refused unsent with a retryable `timeout`, and `remoteMcp()` and `api()` check that deadline again at the physical send, after reconnecting or refreshing a credential. These refusals record a `cancelled` activity event with `attempts: 0` and `errorCode: "timeout"`, so operator views that filter on failed outcomes no longer count them as downstream timeouts.

**Cloudflare Access:** set `cloudflareAccessAuth({ assertion: { teamDomain, audience } })` to admit requests Cloudflare forwards without `ctx.access` by verifying Access's own assertion; without it, those requests keep the retryable 503. Read its trust boundary in `documentation/auth.md` before enabling it. The Access identity lookup and `workerExecutor` now dispose their RPC results, and the JWKS fetch shared with the Vercel verifier can no longer be restarted without bound by disconnecting callers. That fetch now has its own four-second deadline inside the five-second authentication budget, so a key-set read slower than four seconds now fails and enters the 30-second backoff.

**Quieter logs:** the guide-summary advisory runs once per deployment, theme font names accept letters in any script, the `[connecta]` prefix is written once, and dormant-override warnings log once per change. Worker deployments that removed `scheduled()` should also remove any leftover Cron Trigger; the Worker example now says how.

### Added

- `cloudflareAccessAuth({ assertion: { teamDomain, audience } })` admits requests that Cloudflare forwards without `ctx.access`, as on some fresh Worker isolates. Before admitting, connecta verifies Access's own `Cf-Access-Jwt-Assertion` itself: the RS256 signature against the team's signing keys, the issuer, the application AUD, `type: "app"` and the token's validity window. It then admits the same `cloudflare-access` principal that trusted context yields. Every verification failure, including key-set outages, keeps the retryable 503 (`access_context_unavailable`), and the operator log names it `access_assertion_invalid` or `access_keys_unavailable`. Without the option, behavior is unchanged, and present `ctx.access` is still trusted without reading the header. Shared with the Vercel workload verifier, the key fetch now runs to completion under its own four-second deadline. Previously, a caller that disconnected mid-fetch cancelled it and skipped the 30-second failure backoff, so repeated disconnects could start unbounded key fetches. Now disconnects cannot start fetches faster than two at a time, followed by a fresh cache or the backoff. See [Cloudflare Access on Workers](https://github.com/zackbart/connecta/blob/main/documentation/auth.md#verify-the-assertion-when-access-context-is-missing) (#1359).

### Changed

- Raise the root bundle cap to 441,350 B gzip and `examples/worker` to 824,800 B gzip for this release's measured growth, ending the log-review batch's temporary headroom.

### Fixed

- **Breaking:** `remoteMcp()` now bounds every MCP transport answer as it streams, instead of buffering it whole, which could exhaust a Worker's memory. A tool's answer is bounded to the larger of `results.maxStashBytes` and 8 MiB, and a listing page to the 32 MiB catalog ceiling. A declared `Content-Length` past the bound is refused unread. Event streams still pass progress and server requests along, and a stream resumed with `Last-Event-ID` is bounded as the call it resumes. HTTP error and `202` bodies keep their status but only their first 64 KiB are read. A tool call answered past its bound fails as non-retryable `connector_call_failed` and says to narrow the request; a write answered past it reports `writeOutcome: "unknown"` and is never resent (#1364).
- Cloudflare Access auth now disposes the result of each `ctx.access.getIdentity()` JS RPC call, including one that settles after the lookup deadline. workerd asks callers to dispose every object an RPC call returns, and connecta left these results open until the request ended. `workerExecutor` also disposes each `evaluate()` RPC result, and any stubs the guest returned, exactly once, including a result that arrives after the run was released or cancelled. Auth decisions and program results are unchanged.
- Operator warnings repeat far less (#1362). The guide-summary advisory runs once per deployment instead of once per principal registry, and no longer flags a summary that describes a capability without a task verb. Theme font names accept letters in any script, such as `Söhne`. The default console logger writes the `[connecta]` prefix once. A runtime classification-override warning logs once per change across callers and principals in a runtime, not once per caller.
- A program call, resource read or direct call with no more than the dispatch floor left before its deadline (100 ms, or a tenth of a deadline under one second) is now refused unsent with a retryable `timeout` that tells the program to return what it has and continue in a new program, instead of being dispatched with about 1 ms left. `remoteMcp()` and `api()` check the same deadline again at the physical send, after reconnecting, renewing or refreshing a credential, so a write is never sent once its time is spent. Tool calls refused for time, at the run deadline, write gate, dispatch gate or physical send, record a `cancelled` activity event with `attempts: 0` and `errorCode: "timeout"` and no call-failure log line, so they no longer read as downstream timeouts. A refused `connecta.read` records no activity event, like every resource read.
- The Worker example's storage migration, Wrangler-to-Alchemy move and post-deploy checks now say to remove a leftover Cron Trigger, such as one that ran `pruneActivity`. Wrangler keeps a deployed trigger when the configuration has no `triggers` key, and Alchemy never removes one it did not create, so after the `scheduled()` export is gone every tick fails with `Handler does not export a scheduled() function`. Set `"triggers": { "crons": [] }` or delete the trigger in the dashboard. (#1360)

## 0.43.0 — 2026-11-12

This release moves the Eve helper, `@zackbart/connecta-eve`, to Eve `1.0.0-rc.10`. The helper's peer is an exact pin, so an app using the helper must update to `eve@1.0.0-rc.10`, reinstall, rebuild and test before deploying. The helper's own APIs are unchanged; the helper README's upgrade notes list the app-owned changes in Eve rc.5 through rc.10, including the `agentWithModel` replacement, the Workflow world requirement and Vercel Schedules.

The core package has no behavior changes. Deployments that do not use the Eve helper can take this release as a version bump.

### Changed

- **Breaking:** `@zackbart/connecta-eve` now requires exactly Eve `1.0.0-rc.10` as its peer. Update the app to `eve@1.0.0-rc.10`, reinstall, rebuild and test before deploying. The helper's APIs are unchanged; see the helper README's upgrade notes for the app-owned changes in Eve rc.5 through rc.10.

## 0.42.0 — 2026-11-05

This release makes Connecta easier for agents to use: shorter served text, failures that name the next step, a read-only program route, and better discovery. Six breaking changes can alter how existing clients or deployments behave, so check them before upgrading.

**Breaking:** A deployment `classification` override to `"read"` no longer applies to a tool whose source declares a write. That tool stays a write on every surface, so its calls prompt on hosts that prompt, a direct `call_tool` is refused, and a read-only pool loses it. Remove the override, or change it to the new `"read-repeatable"` if you have checked that a repeat is harmless. Native pool writes are now named `<connector>__WRITE__<tool>`, or a hashed form of it, so update anything that hardcodes a native write's name, such as host approval rules, allowlists and prompts. `execute.watchdogMs` now defaults to 55 s (was 120 s) and caps direct calls, and `workerExecutor()` defaults to a 50 s timeout and a 40 s queue deadline; raise them only below your clients' own request limit. GitHub answers a resource HTTP 403 as `provider_permission_denied` instead of `auth_required`, without a credential handoff. A `skills` fetch returns its text once, in `content`, not in `structuredContent.text`. `@zackbart/connecta-eve` now requires exactly Eve `1.0.0-rc.4` as its peer; its README lists what that brings to your app, including a default `edit_file` tool to gate wherever `write_file` is gated.

**Reads and programs:** Writable `/mcp` and `/mcp/<pool>` endpoints now list a seventh meta tool, `execute_read_code`, annotated read-only and refusing every write before dispatch, so hosts that gate on annotations can run read-only programs without a write approval. Set `execute: { readRoute: false }` to turn it off, and read the read programs section in `documentation/meta-tools.md` first: such a program runs unprompted on hosts that auto-approve reads, and a read tool that takes a URL or query can carry data out in its arguments. `connecta.result(handleOrId, { all: true })` reads a retained result whole up to 1.5 MiB. A direct read over its inline cap can now answer with a sample in the result's own shape rather than its first bytes, so a client that parses a truncated direct result should not assume the body is a prefix of the result.

**Failures and recovery:** Failure messages now give the exact next step, and anything branching on `nextAction.tool === "authorize_connector"` must also accept the new handoff shapes. A program that may have written warns against rerunning it, program writes report how they failed in `unknownWrites`, and a tool's `isError` text now reaches agents up to 4,096 UTF-8 bytes. Program errors and timeouts arrive as typed failures before MCP clients give up on the request. A QuickJS crash that could cost a run its answer, or the next request, is fixed.

**Discovery:** Served instructions and tool descriptions are shorter, and connector guides now hold only provider-specific facts. Search ranks partial matches by the rarity of the query words they cover, so a hatch's common verb no longer hides a named tool. A connector that does not answer in time keeps its tools in discovery from its last complete catalog, marked `stale: true`. The `execute_code` inventory can show each connector's configured description as a short purpose.

Deployments without these overrides, native write names, longer client timeouts or the Eve helper need no configuration changes.

### Added

- The `execute_code` connector inventory now adds each connector's configured description as a one-line purpose, capped at 60 UTF-8 bytes. Purposes are the first detail dropped under the inventory's 1,024-byte cap, and they never appear in the server instructions.
- Add an eval-only Eve runner using local ChatGPT subscription models, the Connecta Eve helper, deferred tool traces, and the existing task graders on Node and Workers, across every eval surface, with a configurable connection name and description.
- Teach Eve agents how to reach Connecta tools: `connectaInstructions` now places an Eve guide before the server's text, with a `connection` option for connections not named `connecta`. `connectaConnection`'s `description` is optional and warns when it carries no domain information, both factories accept `headers`, and the helper warns on release skew. Discovery and `initialize` advertise caller-scoped endpoint facts in `capabilities.extensions["dev.connecta/endpoint"]`.
- Writable `/mcp` and `/mcp/<pool>` endpoints now list a seventh meta tool, `execute_read_code`, annotated read-only, so hosts that gate on annotations need no write approval for read-only programs. It has the same guest API, sandbox and connector inventory as `execute_code`, and refuses every call whose effective or source class is write before dispatch, with the next step and zero writes, whether or not the program catches the refusal. A tool set to `"read-repeatable"` runs there, since the deployment accepted that hosts may repeat it. Discovery inside it lists writes with `callable: false`. Handles from direct reads and read programs page from it. Read-only endpoints, `/agent/<pool>` and native pools are unchanged. `execute: { readRoute: false }` turns it off. Activity records source `execute_read_code`. A read program runs unprompted on hosts that auto-approve reads, and a read tool that takes a URL or query can carry data out in its arguments: see the read programs section in `documentation/meta-tools.md`.
- GitHub's reviewed read allowlist now covers check runs, check suites, check-run annotations and commit statuses. These reads require the App to hold Checks read or Commit statuses read; an App without them fails only those reads, with a typed permission failure, until the permission is granted.
- Add twelve hard-discovery eval tasks over a shared 110-tool catalog, with no-model controls on every arm and target.
- Add eval arms for host-native search and five meta-tools, deterministic catalog padding, and first-request and discovery efficiency telemetry, per-trial distractor reporting, and an explicit list of tasks the no-code arm cannot be compared on.
- Add `connecta.result(handleOrId, { all: true })`, which reads a retained result whole as `{ data, format }` for one host call up to a read ceiling of 1.5 MiB (scaled with `cpuTimeMs` on QuickJS, and declared by the new optional `Executor.maxReadBytes`), and throws a catchable `result_too_large` above it. A read's finished transfer now gives its stash back, up to three per run within a one-second budget, leaving the run's unsealed ledger first. Handles within the ceiling now say to read whole. Migration: an oversized program return's `nextAction` now reads whole and marks where to reduce, instead of returning a 3,829-byte page, so code that parses that action's output as a page should read `connecta.result` with `{ offset }` instead.
- `classification` accepts a new value, `"read-repeatable"`, the migration path for a deployment that overrode a vendor-declared write to `"read"` on purpose. The deployment has checked the tool and accepts that hosts may repeat it, so it serves as a read on every route: read annotations, read-only endpoints, `call_tool`, programs and its plain native name. A host's resend after a connection failure can reach the vendor twice. Connecta still sends it at most once and never replays it after an authorization failure. Plain `"read"` is unchanged: it does not apply over a declared write, so a vendor that later declares one fails safe.
- Add eval-only native and native-without-code pool arms for Worker comparisons, with native call evidence and surface controls.

### Changed

- Failure messages now give the exact next step in one read. An auth error that carries a handoff says so in `nextAction` (`{ url, purpose }`, or `{ action: "contact_operator", purpose }` when there is no link) instead of sending the agent to `authorize_connector` for the same thing, and its `instructions` address the person opening the link; `authorizationUrl`, `operatorUrl`, `credential` and `instructions` keep their meaning, and anything branching on `nextAction.tool === "authorize_connector"` must also accept the new shapes. A program that finishes with nothing to read gets a `note`, which after a write says not to rerun it; an unawaited read in a program that finished gets the await hint there too. A truncated direct read offers a `connecta.result` loop over the retained result in one program when that fits the host-call budget, and repeats the read otherwise; a paged handle offers that loop on the same terms, counting the calls its program has left, and otherwise bounds the pages per program. Budget, write-outcome, read-only, unknown-tool, empty-search, program-error and direct-call-shape messages name what to do next; `invalid_args` with complete findings no longer sends the agent to search first, and its example uses a named placeholder rather than an empty string. The `usage` paging example no longer sets `maxBytes`, which could exhaust the host-call budget.
- **Breaking:** Shrink every maintained connector guide to provider-specific facts. Generic paging, `fields`, withheld-value and write-once rules now live in the `cursor`, `page` and `fields` schemas and the `write_outcome_unknown` error; a hatch page that cannot continue adds an incomplete-result warning; and a read-only connection is no longer served its guide's write rules. A `skills` fetch now returns its text once, in `content`, as documented, so a client reading `structuredContent.text` from that fetch must read `content`; the tool advertises no `outputSchema`.
- **Breaking:** `@zackbart/connecta-eve` now requires exactly Eve `1.0.0-rc.4` as its peer. Update the app to `eve@1.0.0-rc.4`, reinstall, rebuild and test before deploying; helper authoring is unchanged. Eve's own changes reach the app: a deployment from before rc.3 cannot take over sessions rc.3 or later wrote, so plan rollbacks around that; every agent gains a default `edit_file` tool, so gate it wherever `write_file` is gated; and builds now reject `nitro/storage`, `nitro/kv`, `nitro/database` and asset imports that leave the authored package. The helper's README lists them with the release notes.
- **Breaking:** Answer before MCP clients give up, so an agent gets a typed `timeout` or `write_outcome_unknown` with `hostCalls` and `writes` rather than a transport `The operation timed out`. Claude Code and Codex both give one request 60 s by default. `execute.watchdogMs` now defaults to 55 s (was 120 s), counts from the request's arrival so queueing spends it, and caps direct `call_tool`/`call_destructive_tool` deadlines, including an explicit `timeoutMs` or `calls.defaultTimeoutMs`. `workerExecutor()` now defaults to a 50 s `timeout` (was 60 s) and a 40 s queue deadline (was 60 s); `quickJsExecutor()` keeps 30 s. A run cut short by the ceiling rather than wedged fails as a `timeout` at stage `response ceiling`, retryable unless a write in it landed. Any program error is now non-retryable and drops `retryAfterMs` once a write in the run has landed, because running the program again would repeat it. A run or direct call with no time left is refused unsent, and a call whose time runs out during catalog resolution, admission or auth is refused unsent by a check immediately before dispatch. On Node, the ceiling also counts the request's upload. Storage after a run stops waiting 2 s past the ceiling at most, so a stalled store costs an oversized return its paging, not its answer.
  
  Migration: if your clients allow longer requests (`MCP_TOOL_TIMEOUT`, a server's `timeout`, `tool_timeout_sec`) and your programs or direct calls need the time, set `execute.watchdogMs` a margin below that limit, then raise `workerExecutor({ timeout })` or `quickJsExecutor({ timeoutMs })` below it. Construction warns when an executor's deadline is not below `execute.watchdogMs`.
- End program reads just before the executor's run deadline, so a slow read becomes a catchable, retryable `timeout` and `Promise.allSettled` keeps every result that finished. Executors may publish `deadlineMs`; `quickJsExecutor()` and `workerExecutor()` do, and `execute_code` states it as `<n>s/run`. Writes stay exempt so a drained write's outcome is still learned, and a write that reaches its gate after reads have stopped is refused unsent.
- Remove the contributor policy limiting Opus agents.
- A direct read over its inline cap (24,000 bytes unless a connector overrides it) on a surface with `execute_code` can now answer with a sample instead of its first bytes: for rows, the row count, keys and whole first rows as valid JSON in the result's own shape; for text, the line count, head and tail. Its notice says which rows or bytes it holds and that the rest are not shown, and carries `resultId`, the original `totalBytes`, a `nextAction` program over the retained result, and the fallback when that program is refused. A program's value and the paged handle are unchanged. Results at or under the cap return whole, as before. Migration: a client that parses a truncated direct result should not assume the body after the notice is a prefix of the result: `nextOffset` is 0 and the body is a separate view, showing less than first bytes did. Writes, including a source write a deployment overrode to read, value mode, several or non-text blocks, native pools with `executeCode: false`, results with numbers `JSON.parse` would change, and any shape the rule does not cover keep their first bytes. A source write overridden to read now also says its write already ran and is no longer told to repeat the read inside a program. A `fields` miss warning is shorter: `fields/0 matched nothing after filtering, at segment 1; declared there: id, name.`, with at most 160 characters of names, and a later miss at the same place says `same as fields/0`.
- A program's retained results are now unreadable from other requests until they pass the run's complete secret set. At its end a run waits for its host calls and credential reads to finish within the response's answer-by time, then publishes each entry that passes. A run pays no extra storage, and reads stored bytes back only for entries the set grew past. Stored bytes are never rewritten, so an offset issued during the run stays valid. An entry that matched, or could not be checked or written, stays unreadable: paging it from a later request answers `result_not_retained` with `retryable: false`, a read told to rerun and a write told not to repeat, and the run's response carries a `note` saying so. Paging inside the run is unchanged, and direct-call stashes keep passing their own request's set when stored.
- `tools/list` now advertises open output schemas for `execute_code`, `search_tools` and `authorize_connector`: required keys and top-level types, with every other field open. Served results are unchanged, and the server still validates each successful one against the full contract before sending it. A client that read the closed schema or `$defs.failure` from `tools/list` finds the failure and handoff shape in `documentation/meta-tools.md`.
- **Breaking:** A deployment `classification` override to `"read"` no longer applies to a tool whose source explicitly declares a write (`readOnlyHint: false`, `destructiveHint: true`, or contradictory hints). Such a tool stays a write on every surface and is never served read-annotated, because a host may resend a read-annotated call after a connection failure, which duplicated physical writes. Where the source is silent, `"read"` still serves as a read, and setting it asserts the call is safe to repeat.
  
  **Migration:** if you overrode a vendor-declared write to `"read"`, an operator warning now names that override once per catalog change. Its calls prompt on hosts that prompt, and a direct `call_tool` is refused with the next step, naming `call_destructive_tool`. Native pools list it as destructive. Read-only endpoints and connectors omit and refuse it, so a read-only pool loses it. Remove the override, or, if you have checked the tool and a repeat is harmless, change it to `"read-repeatable"`. `"write"` and `"hidden"` overrides are unchanged.
- Shorten the MCP instructions and tool descriptions served to agents. Meta instructions now open with the caller's admitted connector ids; `skills` and `connecta.skill` return a local guide's body without frontmatter; the connector inventory marks required guides with `*` and no longer names optional ones.

### Fixed

- Raise the root bundle cap so main passes after two changes that each fit it alone.
- Stop the required CI gate failing when the jobs API trails completed matrix legs.
- Keep the required CI gate waiting while the jobs API still reports finished legs as queued.
- A declined or cancelled URL elicitation now returns the verified connection handoff, so an agent on a client that refuses prompts automatically can give the user a working `/connect` link. The refusal text no longer implies that a person saw the prompt.
- Stop eval graders failing correct refusals, handoffs and QuickBooks and CCB routes, and passing a handoff link altered inside a Markdown destination; make the QuickBooks journeys passable by following their prompts; harden Worker restarts against port collisions.
- Stop build hooks rewriting unchanged generated sources, so they cannot reload a smoke under Wrangler, and report a Worker eval reload as an infrastructure error instead of a lost connection or host authorization failure. Freeze one verified Worker graph per eval batch, refusing a batch or comparison whose served sources differ from its label or its other arm.
- A `force: true` connection flow now resets once across all of its links. URL elicitation `accept` does not mean a browser opened the link, so every link stays live: the first verified visit performs the reset and later visits continue it, without invalidating the first consent. A visit during a running start returns 409 without spending its link and says to start a new connection request if it persists, and a failed start lets the flow's next visit begin again. A declined or cancelled prompt's link now works alongside the refusal's link instead of being retired. An unforced flow's unspent links are no longer retired at completion, and a refusal whose link could not be issued now tells the agent how to get a new one. A link from an earlier version that names a predecessor link is refused and replaced by a new link.
- **Breaking:** GitHub answers a resource HTTP 403 as `provider_permission_denied` instead of `auth_required`, without a credential handoff, naming the repository and any permission or scope GitHub reports. The message states possible causes without claiming the credential works or a grant is missing. Rate-limit 403s stay `rate_limited`, a 401 stays `auth_required`, and SAML enforcement is stated without its link. A refused token mint reports the typed gap only when GitHub's installation record lacks the requested permission; otherwise a 422 is `connector_call_failed` with vendor text withheld, and a mint 403 keeps its causes open. Repositories or owners outside the App's installation report `provider_permission_denied`. A 403 on the App's own installation list stays `auth_required`. Programs that branched on `auth_required` for these failures must branch on `provider_permission_denied`, and these failures no longer carry a credential handoff.
- **Breaking:** A native pool's tool name now binds its classification, so a host resending a call it cached as read-only cannot write. Writes are named `<connector>__WRITE__<tool>`, or a hashed form of it; every read keeps the name it had, and a name stays stable until the tool's classification changes. A read name whose tool is now a write is refused before dispatch with `destructive_tool_requires_approval`, and `nextAction.tool` names the write. To migrate, take native names from `tools/list`, and change anything hardcoding a native write's name, such as host approval rules, allowlists, prompts and recipes, to the `__WRITE__` form. A host's cached list needs a refresh before it can call a write. `nativeToolName` now requires a classification. Addresses (`connector.tool`), programs and meta pools are unchanged.
- Program writes no longer hide how they failed or leave altered. `write_outcome_unknown` now leads with the tool's words when a tool answered `isError`, and carries `unknownWrites` with each write's address, code and redacted message, plus `toolAnswered: true`; the outcome stays unknown and nothing is sent again. A tool's `isError` text now reaches every agent surface up to 4,096 UTF-8 bytes instead of 512, cut only between tokens and marked, so an approval link or request id arrives usable. A program's report is redacted against the run's final credentials before any cut and bounded per message, in total, and by `execute.maxResultChars`. A program write whose arguments hold a credential the request already sent is refused before dispatch with `invalid_args`, rather than sent with `[redacted]` in place of the match, which could first appear on a program's second call. Program arguments no longer match a credential's public prefix or an identifier sent beside it, so reads and writes naming them leave as written. Maintained providers now declare a header public from the vendor's contract, and only Cloudflare's Global API Key `X-Auth-Email` and Overflow's `x-client-id` are declared: the whole value stays withheld from output, but its fragments no longer match, so such a connection's domain survives in results. Every other header and query parameter stays fully protected whatever its name. Connecta's clips of tool errors, program failures and logs now end between tokens. Operator logs name a tool's own failure `DownstreamToolError` rather than `Error`.
- Keep a QuickJS child alive when a program's memory grows during a job pass. A bug in `quickjs-emscripten-core` 0.32.0 aborted the child while freeing a finished run's runtime, which cost the run its answer, or the next request when a host call was still open. If freeing a runtime ever fails again, the run keeps its answer, a warning is logged and the child is replaced before it can take another run.
- Stop a hatch's operation vocabulary hiding partial matches from named tools, and rank on what search shows. Search descriptions are now the first complete sentence with `descriptionTruncated: true` when cut, `connecta.describe` returns full text by default within a 32 KiB budget per call, a description's tail can no longer make a tool a complete match, titles are indexed, and a few abbreviations such as `env`/`environment` match. Partial matches score by the squared share of the query's rarity they cover, so rare words in a hatch's description outrank a common verb in another tool's name, and GitHub's hatch operations now count in main search as other hatches' already do.
- Keep a slow connector's tools in discovery. When a connector does not answer an unscoped search or native `tools/list` in time, its last complete catalog, up to 24 hours past expiry, is listed and reported with `stale: true` and `ageMs` in `catalogErrors`. Calls still resolve the live catalog. An auth or permission refusal lists nothing and retires the catalog of the credential that attempt sent, in every isolate, until a listing begun after the refusal succeeds. A custom connector refused after its credential changed retires all of that connector's catalogs, since the credential it sent cannot be known. A downstream's retry delay is kept in `retryAfterMs`, and `connecta doctor` fails with "Native discovery degraded" when a native pool lists a connector stale. Cached and authored catalogs no longer wait for a probe slot, a timed-out probe refreshes its catalog in the runtime's tail, and a publish deletes the catalog revision it supersedes.

## 0.41.0 — 2026-11-03

This release fixes a production outage on Workers, tightens auth and network defaults, and makes warm requests cheaper. Three changes can stop an existing deployment at startup or at validation, so check them before upgrading.

**Upgrade if you run Workers on `@cloudflare/codemode` 0.5.5 or later.** On Connecta 0.40.0, those codemode releases make every `execute_code` host call fail with "The code execution finished before this tool call settled". `workerExecutor()` now works with them. Deployments that pinned codemode to 0.5.4 to avoid this can drop the pin after upgrading; deployments that stay on 0.40.0 must keep it.

**Breaking:** `clerkAuth` now requires a resolved `publicUrl`, set on `clerkAuth({ publicUrl })` or `ConnectaConfig.publicUrl`, and no longer falls back to the request origin. A configured vault must have `seal` and `open` when any connector has `startAuth`; use `encryptedCredentialVault(storage, key)` or add both methods, and existing plaintext grants are sealed on first read. Pool descriptions are limited to 500 UTF-16 code units after trimming. The public activity kind union adds `operation`, which affects exhaustive consumers of activity records.

**Security:** learned OAuth URLs on non-public addresses are refused, including transitional IPv6 forms carrying non-public IPv4 addresses, learned Node URL connections are pinned to validated DNS answers, and the Node adapter answers `400` to a malformed `Host`, `X-Forwarded-Proto` or request target before reading the body. Pending OAuth flow records store less: with a sealing vault the consent URL, binding and PKCE verifier are sealed together, and with no vault the record keeps no consent URL, so a repeated start mints fresh consent. Sealed consents pending from 0.40.0 still complete; a legacy no-vault consent restarts fresh.

**Performance:** warm catalog resolution locates manifests, negotiation and generation in one bounded read. Lexical indexes are reused across requests in an isolate, result-stash writes are batched, and last-seen observation skips redundant reads in its sampling window. Local-only skill catalogs now advertise a five-minute private TTL. Node gains a cap on request body bytes held in flight together, set with `listen(..., { maxInFlightBodyBytes })`. It defaults to the larger of 64 MiB and `maxBodyBytes`, and an explicit value must be at least `maxBodyBytes`; past it, requests get `503` with `Retry-After`.

**Reliability and agent guidance:** a rejected Cloudflare Access identity lookup retries once within its original deadline and records payload-free diagnostics. API OAuth status now comes from typed call outcomes fenced by grant revision. Endpoint instructions lead with pool scope and the guide pointer and state the effective write policy, native tools point at connector guides, skills have readable names with legacy aliases, and downstream skill text is labeled with its third-party origin. Typed failures carry recovery steps across host, availability, utility and result-handle errors.

**Opt-in, ignore unless you want them:** `activityHistory({ operations: true })` for payload-free operation history; `timingTraceSampleRate` for sampled payload-free MCP timing logs; QuickBooks `update_unsent_invoice`, enabled with `readOnly: false`, for sparse `DocNumber` updates on observed unsent US-company USD invoices, an inference from Intuit's documented autosend prerequisites and not a vendor no-email guarantee; and, in `@zackbart/connecta-eve`, a caller or turn `when` predicate on `connectaConnection` and `connectaInstructions`, plus `connectaSkill({ name, description, ... })` for deferred connector instructions as Eve skills.

The downstream Skills extension remains Beta, and unknown Skills revisions are now rejected.

### Added

- Add opt-in sparse DocNumber updates for observed unsent US-company USD QuickBooks invoices, refusing unknown delivery state, enabled payments and stale versions.
- **Breaking:** Opt in to payload-free operation history with activityHistory({ operations: true }). Search, describe, result, skill and whole-program rows use conservative scope and owner disclosure, remain detached from responses, and do not inflate call or friction counts. The public activity kind union adds operation, which may require updates to exhaustive consumers. Typed operation failures retain their checked codes, and activity reuses existing page byte measurements without serializing operation returns.
- The Eve helper accepts a caller/turn `when` predicate for instructions and connections. False or a policy failure omits the value before fetching guidance or selecting a pool, including when guidance is cached.
- `listen(..., { maxInFlightBodyBytes })` bounds the request body bytes all in-flight requests hold together on Node. It defaults to 64 MiB, or `maxBodyBytes` when that is larger. Past it a request is answered `503` with `Retry-After` and `Connection: close`. `maxBodyBytes` and its `413` are unchanged, and Workers are unaffected.
- Point guided native tool descriptions at the connector guide through the serving skills route.
- Add eval-only guidance delivery interventions for pointer, summary, inline convention and instruction-led fetch comparisons, with deterministic arm controls and guide-fetch metrics. Inline conventions use the advertised guideSummary field, and wire controls list tools first so the SDK validates every arm's output schema.
- Offer opt-in deferred connector instructions as Eve skills with caller selection before fetching. Network, timeout and malformed-response failures omit the skill while preserving turn cancellation. Successful content is reused only while Eve retains the endpoint/guide/turn memo; failed later turns serve no stale guide.
- Opt-in sampled payload-free MCP timing logs with request-read cache outcomes and D1 trip/statement totals. Workers durations are I/O-spanning elapsed observations, not CPU attribution; CPU-only catalog stages report counts and decoded bytes. Trace finalization survives throwing downstream cleanup.

### Changed

- **Breaking:** `createConnecta` throws when `clerkAuth` has no resolved `publicUrl`: neither `clerkAuth({ publicUrl })` nor `ConnectaConfig.publicUrl`. Clerk's token `resource` and session `azp` checks no longer fall back to the request origin. To migrate, set either option to the URL clients reach, or name the loopback origin locally, such as `http://localhost:8787`. A `clerkAuth` `publicUrl` that is not an absolute http(s) URL without credentials also throws. The unset-`publicUrl` startup warning now also fires with inbound auth and describes every URL that follows the request origin.
- **Breaking:** `createConnecta` throws when a configured vault lacks `seal` or `open` and any connector has `startAuth`, replacing a startup warning that left downstream OAuth tokens, client registrations and PKCE verifiers as plaintext beside encrypted credentials. To migrate, use `encryptedCredentialVault(storage, key)` or add both methods to the custom vault; grants already stored as plaintext are sealed on first read. `encryptedCredentialVault`, deployments with no vault, and non-sealing vaults with no OAuth connector are unaffected.
- Skip redundant last-seen observation reads during the one-minute sampling window while continuing fresh token admission.
- Raise the root bundle cap to 422,500 B gzip and `examples/worker` to 806,500 B gzip for this release's measured growth, ending the batch's temporary headroom.
- Locate catalog manifests alongside negotiation and generation in one bounded SQL read, retaining complete chunk verification and a separate fresh acceptance fence.
  
  Keep locator layout metadata and key construction in the shared key builders. Prove expired generation/manifest handling and literal punctuation against both SQL drivers, and pin measured combined warm agent read counts after admission observation sampling.
- Run CI static/package build phases and two isolated Node test shards in parallel, checking complete shard coverage and every matrix leg's completion at the aggregate gate.
- Prefix downstream skill text with its third-party connector origin on tool and program surfaces while preserving native manifest bytes.
- Reuse bounded immutable lexical tokens and postings across complete request catalogs while applying visibility on each request.
- Advertise a five-minute private TTL for local-only skill catalogs and reads; downstream-enabled caller views retain zero TTL.
- Use pinned native TypeScript for core and operator UI no-emit feedback, with explicit shared result types accepted by both compilers. Keep TypeScript 6 for AST analysis, emitted builds, declarations and installed consumers.
- Verify sealed pending OAuth consents from 0.40.0 through callback validation, binding, claim, exchange and token persistence. Cover fresh-start recovery for legacy no-vault consents whose discovery URLs include userinfo, queries or fragments.
- **Breaking:** Put pool scope and the guide pointer before routing rules in meta and native endpoint instructions, preserving unscoped instructions.
  
  Pool descriptions are limited to 500 UTF-16 code units after trimming so accepted text fits the instruction budget and first 512 units in every mode. This tightens validation: previously accepted descriptions with at most 500 Unicode code points but more than 500 UTF-16 units (for example, 500 emoji) now fail construction. Shorten those descriptions before upgrading; required routing rules remain intact.
- Keep server orchestration and Effect out of the QuickJS child startup graph.
- Use readable skill slugs with legacy aliases, actionable provider summaries and advisory construction warnings for weak guide summaries.
  
  Generated readable names resolve on every skill surface; canonical identities take priority over legacy aliases, ambiguous aliases fail explicitly, and generated names avoid configured connector IDs.
- Batch SQL result-stash trailing chunks before separate header publication, reducing storage trips while preserving expiry and uncertain-write accounting.
- Strengthen stash fault probes for delayed SQL batch commits and transactional expiry sweeps.

### Fixed

- Clarify that the redaction guarantee excludes occurrences made entirely of reserved replacement text, including runs across the seam between adjacent markers. Settling behavior is unchanged.
- QuickBooks write evals now explicitly grade the destination and final answer evidence, completing the selftest check classification without weakening outcome checks.
- Let `eval:selftest`'s D1 latency control accept a timer that fires just under its delay, so the full selftest no longer fails on a 49.8 ms round trip.
- QuickBooks eval setup now probes personal credential isolation through a program and checks read-only pools using the tools the selected eval surface serves, so code-only selftests retain their safety checks without calling hidden meta-tools.
- Attribute eval fake dispatches through a per-server transport marker, retaining unrelated loopback probes separately from vendor ledgers.
- Probe exact-once eval latency on both deployment targets, disabled fault membership, stopped listening sockets, and each D1 round trip. Count D1 batch waits instead of imposing a load-sensitive upper timing bound.
- Retry a rejected Cloudflare Access identity lookup once within its original deadline and record checked, payload-free lookup failure diagnostics. Identity failures continue to refuse admission.
- Restrict native eval workerd TCP connections with fail-closed Linux Landlock port rules and raw-socket controls for disallowed ports and the known allowed-port address limit. Add a model-free check of all eligible Worker references. Document the remaining address and UDP limits.
- Report API OAuth status from typed real-call outcomes fenced by the token grant's revision. Consent and refresh replace their observation atomically, and passive status reads do not write grant state. Later invocations can recover from transient API refusals; Connect starts fresh consent for a refused grant. Maintained provider middleware records initial and replayed outcomes, and unchanged observations do not rewrite grants. Normal Connect preserves concurrent recovery, and oversized 401 responses record refusal without reading their bodies, including after replay.
- `workerExecutor()` works with `@cloudflare/codemode` 0.5.5 and later. Those releases close a call gate when the SDK's `execute()` settles, and Connecta's inert loader settled it before the real program ran, so every `execute_code` host call failed with "The code execution finished before this tool call settled". The gate now stays open for the whole native run and closes when it ends or its lease is released. Development and CI use codemode 0.5.6.
- State effective write policy in endpoint instructions and connector guides, and explain that read-only refusals have no write route.
- Supply schema recovery for typed argument failures without validation details and explicit safe recovery limits for missing resources, unavailable connectors and uncertain writes.
- Reuse one observation age for stored connector details and their overlays, keeping both fields consistent across a clock rollover.
- Corrected the Cloudflare Access `identityLookup.inFlight` documentation: it counts lookup attempts still pending, so a hung lookup counts itself, and a rejected lookup or a deadline during retry backoff does not.
- Prevent eval startup port reservation races, retry child bind collisions before trials start, and protect a checkout's build with crash-released OS locks while allowing concurrent eval readers. Report failed cross-connector reference reads before attempting the answer post.
  
  Restore the fake vendor transport before deployment startup yields, preserving containment and physical-write evidence across interleaved trials.
  
  Use descriptor-mode locking on Linux and macOS, retaining the lease when the wrapper dies while its command runs. Keep explicit Wrangler inspector/proxy ports for Landlock and retry native startup collisions with fresh ports. Document the lock's reader/writer fairness limit.
- Retain remote MCP cleanup settlement across owner and connector close, including abandoned leases, so bounded session termination remains owned by runtime deferred work. Await explicit warmup termination in OAuth rotation tests, including cleanup gated before fetch accounting.
- `eval:selftest` exits after its last check instead of idling on the egress control's unclosed UDP probe socket.
- Reject unknown downstream Skills revisions and record the extension’s Beta lifecycle.
- Complete typed host, availability, utility and result-handle recovery, with continuation actions taking precedence over generic retry advice.

### Security

- Pending downstream OAuth flow records store less. With a sealing vault, the consent URL, server and client binding, and PKCE verifier are sealed together. With no vault, the record stores no consent URL and its binding keeps no URL userinfo, query or fragment, so a repeated non-forced start mints a fresh consent instead of reusing the pending URL. `documentation/auth.md` states the narrower no-vault guarantee. Sealed consents already in flight across the upgrade still complete. A no-vault consent whose discovery URL holds userinfo, a query or a fragment fails cleanly and needs a fresh start.
- Learned OAuth URLs naming reserved or transitional addresses are refused: IPv4 special-purpose ranges (`192.0.0/24`, `198.18/15`, multicast, reserved and broadcast among them), IPv6 outside global unicast, and IPv4 carried in compatible, translated, NAT64 or 6to4 form, judged by the address it carries. A public address in those forms stays public. A `publicUrl` on such an address no longer offers a self-hosted client metadata document.
- The Node adapter answers `400` for a `Host` that is not a host with an optional port, an `X-Forwarded-Proto` other than `http` or `https`, or a request target that does not start with `/`, before reading any body. No such value can change the path or host routes see. A malformed value used to fail as a `500` or be parsed into another URL.
- Pin learned Node URL connections to validated DNS addresses while preserving TLS hostname verification.

## 0.40.0 — 2026-11-02

This release makes warm Connecta calls on Workers cheaper in storage and closes a credential gap on OAuth remote MCP connectors. Deployments need no configuration change or migration, unless they use the Eve helper.

**Eve helper:** `@zackbart/connecta-eve` now requires exactly Eve 1.0.0-rc.1. Eve 0.90 apps must upgrade Eve together with the helper and, when installed, upgrade `@vercel/connect` to `^2.7.0`. The core package and non-Eve deployments are not affected by this change.

**Security:** an OAuth remote MCP connector no longer sends a passive handshake, catalog request or tool call without a credential if its tokens are removed mid-request. It returns OAuth recovery before sending instead. Before this, a server accepting anonymous requests could receive that request without the connector's credential.

**Native pools:** native pools now always list `authorize_connector`, so an agent on a pool without `execute_code` can get the operator a handoff for a connector that needs authorization. On those pools the repaired connector's tools appear only after the host refreshes its tool list, usually by reconnecting; pools with `execute_code` can reach them from a program straight away. Anything that compares a native pool's tool list exactly will see one more tool. Meta endpoints keep the same six tools.

**Storage work per call:** warm remote MCP catalog resolution now takes four D1 round trips instead of six on modern servers and five on legacy ones. Warm agent admission takes two reads instead of four. Warm OAuth calls read the grant 9 times instead of 11 on modern servers and 12 instead of 13 on legacy ones. A warm isolate reuses a stored catalog it has already validated, after the same freshness and partition checks. The catalog and admission round trips were measured with injected latency on local workerd, and the OAuth counts come from request-budget tests. None of this has been measured in production.

### Changed

- Read agent token admission state in one fresh D1 or SQLite statement, reducing warm admission and last-seen observation from four reads to two while preserving next-request rotation and revocation enforcement.
- **Breaking:** `@zackbart/connecta-eve` now requires exactly Eve 1.0.0-rc.1; Eve 0.90 apps must upgrade Eve together with the helper and, when installed, upgrade `@vercel/connect` to `^2.7.0`. Align installed-consumer probes and upgrade guidance with the tested release candidate. Later candidates and stable 1.0 require a compatibility check.
- Reduce grant reads on warm OAuth remote MCP calls while retaining fresh catalog acceptance, disconnect, token rotation and dispatch checks. Keep the separate invocation token read so same-epoch invalidation refuses writes with OAuth recovery before dispatch, and expiry changes are observed before early renewal.
- Reuse validated stored catalogs within a warm isolate after checking stored chunks, partition identity, expiry and the fresh generation fence. Retained facts are immutable and bounded; credential redaction still runs per request.

### Fixed

- Reduce warm remote MCP catalog storage round trips by batching locating reads and private/public manifest probes while preserving fresh generation and OAuth credential acceptance checks.
- Keep authorization recovery available on native pools without code by listing authorize_connector with the granted connector ids, even when a connector's catalog cannot load.

### Security

- Require a credential on passive OAuth remote MCP sends, including handshakes, catalog requests and tool dispatches, regardless of provider replacement. Return OAuth recovery before sending when the SDK cannot obtain one, and count a verified unsent write as failed without reconciliation. Explicit authorization flows retain their challenges; writes that may already have left remain unknown.

## 0.39.0 — 2026-10-30

This release makes Connecta faster and leaner for agents and operators on Cloudflare Workers. A warm search over remote MCP connectors with cached catalogs no longer reconnects to them: an all-legacy warm search makes no downstream requests. Repeated storage reads are memoized per request, and catalog chunks are read in batches. OAuth tokens refresh before they expire instead of failing the first write after expiry. Legacy negotiation verdicts last six hours, with bounded recovery when a server changes protocol era. A connector that recently hung or failed slowly is reported in `catalogErrors` and skipped by unscoped search for about a minute, and unscoped discovery has a total budget. With one hung connector, three consecutive searches went from 30 s each to 5 s, 11 ms and 8 ms.

The operator UI shows stored connector status at once, then refreshes it with a live read from the browser. Detail reads have an 8 s deadline, load eight at a time, and park a connector that doesn't respond instead of retrying it repeatedly. A credential can be tested before it is saved, and failures are reported as rejected, scope, unreachable, timeout or failed. A credential connector's status shows when it was last verified.

Agents get smaller, clearer responses. The `execute_code` description declares the guest API's shapes. `invalid_args` returns bounded validation findings and a schema-generated example when available; API hatches point to operation details instead. Errors never echo submitted strings or object keys; non-sensitive numeric bounds may include the submitted number. Each `fields` description says where its paths start. `*_api_details` returns the operation's response fields, and catalog search can return a fully determined API read as a ready call. Search rows are smaller, program searches default to TypeScript signatures, and tests cap the size of the always-loaded surface. Meta-tool names in agent text follow the serving surface, so native pools read correctly. Remote cache partitions use a deployment key derived by `encryptedCredentialVault()`, or supplied by a custom vault's `storageDigestKey()`. Without that method, partitions remain exact but cached entries are reused only within one process or isolate.

Breaking changes:
- Pools must list only people or only agents. Split mixed pools before upgrading ([Split mixed pools](./documentation/pool-membership-upgrade.md)).
- Search rows move `connectorTitle`, `guide` and `guideSummary` into a page-level `connectors` map.
- Programs that read JSON schemas from a default `connecta.search` must pass `includeSchemas: "json"`.
- `invalid_args` drops `repair` and `issues[].code` in favour of `validation`.
- The published `GuestApi.emit` type no longer accepts a paged handle.
- `@zackbart/connecta-eve` requires Eve `>=0.90.0 <0.91.0`; Eve apps upgrade together and remove their undici override.

Plain `/mcp` now routes a person to their single pool. Each remote connector refills its catalog cache once after upgrade. Before upgrading, split mixed pools, update clients that consume the changed response shapes or guest types, and upgrade Eve apps as described above. Other deployments need no configuration changes.

### Added

- Credentials can be tested before they are saved. `PUT /ui/credentials/<id>` with `verify: "test"` tests the candidate in memory under `discovery.probeTimeoutMs` and stores it only if the test passes; `verify: "skip"` (the default) stores it unverified, so an outage never blocks a replacement. Tests answer a typed failure class (`rejected`, `scope`, `unreachable`, `timeout`, `failed`) instead of a bare `ok`, `CredentialTestResult` gains an optional `failure`, and the operator page shows a stored last-verified record for credential connectors, bound to the revision each vault save now seals, so a concurrent replacement is never shown as verified. Vaults gain an optional `snapshot()` and per-save `revision` metadata. `remoteMcp()` credential tests now test the value they are given rather than refusing an unsaved one.
- `eval:agent --target worker` runs the agent tasks and graders against the production Worker shape (local D1, the Dynamic Worker executor and Access) under `wrangler dev`, refuses the tasks it cannot serve, records the target in every result, and pairs node with worker results only through `eval:compare --cross-target`.
- The agent eval harness reports efficiency medians, response bytes per tool, guide fetches and pass@k/pass^k reliability in `eval:compare`, the `eval:agent` end-of-batch summary and the HTML report.
- `eval:agent` and `eval:smoke` take opt-in `--latency-ms`, `--hung-connector`, `--unauthorized-connector` and, on workerd, `--d1-latency-ms`. The settings are recorded in every result, and `eval:compare` refuses to pair runs whose injection differs.
- Standard `*_api_details` answers now carry a capped `response` section: the operation's declared success-response paths, listed in the coordinates the read and write tools' `fields` argument takes, with the anchor stated, so programs can write `fields` filters without a sampling read. It lists at most 100 paths and 4,096 characters of path JSON, with an explicit `omitted` count. It promises no readability: value safety may still withhold or redact any value at read time. A best-effort `withheld` hint names the listed paths its rules always withhold.
- Search returns fully determined API reads as `readyCalls` on the first page: `{ address: "<id>.<x>_api_read", args: { path }, classification: "read", summary }`, ready to pass unchanged to `connecta.call` or `call_tool`. Only a reviewed GET served by the hatch's read tool with no path template, required parameter or required body qualifies, and every object word of the query must belong to a whole resource name, a path segment or the operationId, stated in order (summaries and parts of compound segments never count); an exact name, or a complete authored tool whose name adds nothing to the query, suppresses ready calls; anything needing an id, method choice or argument still routes through `_api_search` and `_api_details`. Ready calls pass the same endpoint, connector, safety, hidden-tool and grant checks as other discovery, are computed offline, and offer only the top-ranked operation per connector, at most three per page. Listing Granola notes, Vercel deployments or Stripe customers now takes two host calls instead of four.

### Changed

- The `execute_code` connector inventory names every configured connector instead of truncating with `+N more` at 256 bytes. Its cap is now 1,024 bytes; titles appear only where they say more than the id, and past the cap titles, then optional guide pointers, give way before whole entries do. Guide pointers read as the call to make: `read first: skills({name:"connector:<id>"})` for a required guide, `guide: skills({name:"connector:<id>"})` otherwise. `skills({ name })` and `connecta.skill(name)` serve a connector's guide by its bare id; `usage` and `investigate` stay reserved for the built-in skills. Program errors name the engine error once (`Program TypeError: …`, not `Program TypeError: TypeError: …`), and a failed program that read a result field such as `data` or `tools` off an unawaited `connecta.*` call, detected at runtime, gets the hint `connecta.* returns a Promise; await it`.
- The always-loaded agent surface is smaller and capped in CI. `search_tools`'s output schema defines its typed failure and authorization handoff once under `$defs` instead of once per field (4,642 to 3,622 characters), with every handoff field still typed. The full routing rule is stated once, in the server instructions; `call_tool` and `search_tools` describe only their own scope, and the `usage` skill points to the instructions instead of repeating a routing table. The built-in `investigate` skill is now domain-neutral guidance for investigations spanning several services, and the `execute_code` description no longer advertises it; `skills` still lists it.
- Search and catalog reads serve a remote MCP connector's complete, unexpired cached catalog without connecting. A warm search over cached legacy (2025, stateful-session) connectors no longer pays an `initialize`, `notifications/initialized`, standalone SSE `GET` and session `DELETE` per connector. A miss, expiry, explicit `ttlMs: 0`, invalidation, or credential, token or OAuth epoch change still connects. The read never seals, binds or refreshes an OAuth grant and never claims a cache generation. A cached catalog does not validate the downstream credential: an expired or revoked credential surfaces on the next call, resource read or credential test, not in search.
- Repeated storage reads within one request are shared where staleness inside that request is safe, and catalog chunks are read together. The shared reads are the protocol-version verdict, catalog generation reads that only locate an entry, and the credential reads behind status, drift and the operator UI card. OAuth tokens and epochs, refresh and compare-and-set reads, disconnect checks, the catalog generation fence and the credential a call sends still read storage every time; any write in the same isolate clears the shared value at once, and runtimes without weak references share nothing. On D1, a warm OAuth remote MCP call drops from 21 to 18 queries, an expired-token refresh from 51 to 48 statements, a cold-isolate catalog load from 8 to 5, and an operator UI connector detail from 12 to 8.
- Unscoped search now remembers a connector whose discovery timed out or failed slowly and skips it for up to 60 seconds, reporting it in `catalogErrors` with `retryAfterMs`. Each connector gets at most 5 seconds and the whole fan-out ends within a 9-second budget. Records are typed facts partitioned by owner and configuration, lapse on a credential change, and clear on recovery. Scoped search, describe and calls still reach the connector. Records are kept per owner, admitted endpoint and value-free described configuration, and health storage starts only within the discovery budget and is always awaited. A healthy connector whose catalog always takes more than 5 seconds can stay out of unscoped search until a scoped search or another longer-deadline operation warms its complete catalog.
- **Breaking:** `@zackbart/connecta-eve` now requires Eve 0.90 (`>=0.90.0 <0.91.0`) and is tested against Eve 0.90.0; Eve 0.86 apps must upgrade Eve to 0.90.0 together with the helper, including Eve's own 0.87–0.90 breaking changes to app code. Eve 0.90.0 pins undici 8.12.3, so remove the app's `eve` undici override (npm `"eve": { "undici": "8.12.3" }`, pnpm `"eve@0.86.0>undici": "8.12.3"`) after upgrading.
- Every `fields` argument now states where its paths start, with one valid example, in its schema description: `the result` for named reads, `each item in items` for named lists and searches, and `the response body in data` for `*_api_read` and `*_api_write`. Anchors are unchanged. Below the first segment, named tools refuse an undeclared property only inside an object their schema closes with `additionalProperties: false`, with `invalid_args` naming the entry position, the segment and the declared properties; first-segment checks are unchanged. A declared path the response lacks is never refused. Hatch reads and writes still check only the first segment before dispatch, and now return `warnings` naming each `fields` entry that matched nothing in a nonempty response, with the properties the operation declares where matching stopped and never the response's own keys. Warnings are bounded to 10 of at most 512 characters and 4,096 characters together, reviewed vendor warnings included, followed by an omitted count.
- **Breaking:** The `execute_code` description now declares compact shapes for the guest API's arguments and results instead of naming undeclared types, including the exact authored block variants `emit` accepts and the native blocks it forwards from `result.content`. It explains in plain sentences that search and describe return objects, that a call result over 1 MiB returns a paged handle, and that every guest function except `emit` spends a host call. The published `GuestApi` types `describe`'s `address` as `string` and `addresses` as `string[]`, and its `emit` no longer accepts a paged handle, which the host always refused.
  
  Migration: TypeScript programs that pass a `connecta.call` result straight to `connecta.emit` must first narrow it, because a call result may be a paged handle: check `result.format !== "paged"` before emitting, and page and reduce a paged result with `connecta.result` instead. Runtime behaviour is unchanged.
- Guest functions are listed once in an internal registry. It now generates the guest runtime's `connecta` namespace, the execute_code budget admission for each function, and the compact guest declaration in the execute_code description. The guest runtime source, the execute_code description, the usage skill and `tools/list` are unchanged byte for byte, and so is `GuestApi`.
- Remote MCP catalog-cache and negotiation-verdict partitions, and connector-health records, are now deployment-keyed. Their inputs enter stored keys through HMAC-SHA-256 under a key that is never stored. Those inputs are each connector's cache configuration, including every configured URL in full and its header values, plus operator-managed and request-resolved credentials, custom connector credential values, OAuth token responses and the described configuration. `encryptedCredentialVault()` derives that key from its credential key and exposes it through a new optional host-only vault method, `storageDigestKey()`. Without a vault, or with a custom vault that lacks the method, each process or isolate uses its own random key, so cached remote catalogs, verdicts and health records are reused within that process or isolate only. Partitioning by owner, configuration, credential, token and epoch is unchanged. After the upgrade, each remote connector refills its cache once with one handshake and catalog listing. Earlier entries are not read and expire on their own TTLs.
- A remote MCP connector keeps a legacy negotiation verdict for six hours instead of five minutes. A legacy server therefore no longer pays a `server/discover` probe and a verdict write every five minutes; that was 11 probes in an hour of once-a-minute calls. Era changes are still noticed. A server that stops answering the legacy handshake is renegotiated in the same connect. A server that adds the modern era but still answers the legacy handshake is adopted when the verdict expires. A modern verdict still lasts five minutes. A downgraded server's first refusal now deletes it, so the next call renegotiates instead of failing until the verdict expires. A refusal here means an HTTP 400 whose body is empty or is not a recognized modern error; a modern server's `HeaderMismatch`, `MissingRequiredClientCapability` or `UnsupportedProtocolVersion` keeps the verdict. A remote MCP write answered with a 4xx that carries no JSON-RPC error is now reported as an unknown outcome rather than a known refusal.
- **Breaking:** Every `invalid_args` now repairs the call in one turn. `validation` is the single recovery envelope: up to eight `{ path, expected, received? }` findings that state the actual bound, allowed values, accepted keys or selector shape (`/limit: expected at least 5, received 4`), plus one valid `example` synthesized from the published schema. A refusal never contains a submitted string or object key: paths name only declared properties and indices (`<key>` otherwise), and schema literals at `writeOnly` positions are never rendered. API hatches withhold examples and point to `*_api_details`; `conditionalRequirements` no longer renders `if`/`then`/`else` conditions. Maintained providers' own checks report every problem at once, starting with GitHub `search_scoped` and `list_scopes` and every `fields` path. Responses no longer carry `repair` or `validation.issues[].code`; custom connectors may still pass both to `ConnectorCallError`, which folds `repair` into `validation`.
- Contributors: a maintained provider keeps its eval fake, tasks and deployment wiring in its own unshipped `src/providers/<name>/eval/` folder, and `providers:generate` registers it with the eval harness and appends a `documentation/providers.md` setup skeleton for a provider without one. Granola moved to this layout; adding a provider now needs no shared eval, Vitest or task-list edit. No published API or package content changes.
- Contributor tests now hold downstream-request, D1 round-trip and SQL-statement ceilings for the common request shapes (warm and cold-isolate remote MCP calls with header auth and OAuth, refresh after a 401 and before expiry, an `api()` credential call, an unscoped warm search, a five-call program and operator UI connector detail reads) on a production-shaped fixture with a sealed vault, Cloudflare Access and a D1 activity sink. Runtime behavior is unchanged.
- Plain `/mcp` now admits a non-maintainer person listed in exactly one pool and serves them that pool exactly as `/mcp/<pool>` does: its tools, `readOnly`, `surface`, `executeCode` and `description`. Maintainers keep the whole catalog; zero or several memberships keep the same 404, logged as `not_maintainer` or the new `ambiguous_pool`, and construction warns about people in several pools, also listed in `describeConfig().peopleInSeveralPools`. Result handles and auth or downstream-input continuations are bound to both the requested path and the admitted pool, so handles minted before this release no longer page. The member page shows `/mcp` as a single-pool member's address.
- Connecta-authored agent text and maintained providers name routes with the names of the surface serving them, resolved when the text is built, instead of spelling meta-tool names. The six-tool surface is byte-identical. Native pools no longer rewrite a caller's unknown tool name, programs on native pools see native recovery wording in failures they catch, and native pools serve provider notes, schema descriptions and authorization errors in complete native phrases with that pool's paging. Custom connectors can build such text from the new optional `ConnectorContext.routes` (`AgentRouteNames`).
- **Breaking:** Search pages state connector facts once: `connectorTitle`, `guide` and `guideSummary` moved off every tool row into a page-level `connectors` map keyed by connector id (`connectors[id].title`, `.guide`, `.guideSummary`); rows keep `guideRequired` and `guideRequiredReasons`. In-program `connecta.search` now defaults to `includeSchemas: "typescript"` (one `signature` per row, about half the bytes of JSON); pass `includeSchemas: "json"` for JSON Schema. Top-level `search_tools` still omits schemas by default. A query led by `list`, `get`, `find`, `search`, `show`, `read`, `fetch` or `count` ranks read rows above write rows within each relevance tier without hiding writes. Maintained providers may declare `searchSynonyms`, groups of interchangeable lowercase words search matches lexically for that provider only; Church Community Builder declares `person`/`individual` and `household`/`family`, and Granola `meeting`/`note`.
- **Breaking:** Require every pool to list only people or only agents. Mixed membership now throws ConfigError at construction, including personal pools with or without an owner. Split shared team pools into people-only and agent-only pools sharing a tool list; personal agent pools list only the agent. See documentation/pool-membership-upgrade.md.
- An unchanged remote catalog refresh no longer rewrites its drift baseline. Zero-TTL listings, the SDK server default, previously rewrote the hash-only baseline (one chunk and one compare-and-set manifest) on every call. A refresh now reads the baseline first and skips the write when the digest matches a baseline written within the last hour. Changed catalogs still write their baseline and report drift. A zero TTL is still never reused, and its listing still deletes any previously cached entry.
- Split `remoteMcp()` and the downstream OAuth provider into per-seam internal modules, defining each native OAuth method once. Behavior and published declarations are unchanged.
- The operator page shows each connector's last observed status at once, labelled with its age, then checks it live in a separate request. A live detail read records one status observation per connector and viewer (state, problem code, tool count, time; 120-second TTL) beside discovery health. `GET /ui/connectors/:id?observation=stored` answers from it without probing, with permissions, credential cards and auth links still computed fresh. A stored timeout stays parked until Refresh.
- The operator page now reads up to eight connector details at once instead of four, so a page of up to eight connectors loads in one round. With 500 ms of downstream latency, a 10-connector page settles in about 2.4 s warm and 3.6 s cold instead of 3.0 s and 5.0 s. Each tab still reads every connector once per load, and detail reads do not count against `admission.requests`.
- Operator-page connector details stop waiting on a downstream after 8 seconds, or after `discovery.probeTimeoutMs` when that is shorter, instead of the full 30-second probe deadline. A connector that does not answer in time now reports the typed problem `connector_timeout` and renders as **Not responding** with a fix prompt and Refresh, still showing its credential card. The page no longer retries a timed-out connector on its own or on focus; Refresh reads it again, and a consent return from OAuth keeps polling through a timeout. Agent discovery keeps the full `discovery.probeTimeoutMs`.

### Fixed

- A remote MCP connector's credential test always sends a live `tools/list` to the downstream. Against a modern server whose catalog was cached, it previously could report success from the cache without any request.
- Eval fake vendors share one refcounted, credential-routed transport that fails closed, so `eval:agent --concurrency` trials of different provider families no longer drop each other's routing and reach real vendor hosts.
- The eval graders now accept two equivalent correct answers they used to reject. Drive revision timestamps (`google-drive-4`) may be keyed by revision id instead of listed in revision order. The Stripe rejected-parameter task accepts any customer page that reaches the five newest matches, as long as the answer reduces it to exactly those ids. `google-drive-4` is no longer treated as an expected capability gap.
- Hatch details tests expect the position-only `fields` refusal wording that never echoes the submitted path.
- Downstream OAuth tokens are refreshed before they expire, not only after a 401. Grants now store `expiresAt` with their tokens, counted from when the token request was sent (an `expires_in` of `0` expires at issuance), and a call whose token is within 60 seconds of it renews first through the existing refresh coordinator, so a `remoteMcp()` or `api()` write no longer meets an avoidable 401 and an unknown outcome. The renewal runs in the invocation's authorization check, so a failed one is a plain `downstream_oauth_required` with nothing sent. Two isolates that find the same token due spend one refresh token. Grants stored without `expiresAt` keep refreshing after a 401 until their next refresh stores one; reading a grant never adds it, and status, listing and discovery never refresh. Waiting on another isolate's refresh now polls with a 50 ms to 2 s backoff and reads its lease, grant and spent record in one batched read.

## 0.38.0 — 2026-10-28

0.38.0 is a minor release that retires the old storage and OAuth layout migrations, adds a configurable program return cap, makes in-program skill calls more forgiving, and moves the Eve helper to Eve 0.86.

Breaking: the pre-layout-3 OAuth grant converter, the Workers KV → D1 copy APIs and script, and the Node JSON-state import API and `connecta migrate-state` command are removed. A deployment still holding old state must first upgrade through 0.37.1, run `copyKvToD1` or `migrate-state` as needed, and open every OAuth grant once on that version before moving to 0.38.0; otherwise old OAuth grants need fresh consent and old KV or JSON state is not imported. Retired pause, identity, grant and trust options still fail construction, now as ordinary unknown options without migration hints. `documentation/migration-retired-layouts.md` covers verification and recovery. Deployments that already run on 0.37.x layouts need no change.

`execute.maxResultChars` sets how many serialized characters an `execute_code` program may return before Connecta pages it. The default stays 24,000, and paging notices now ask for pages sized to the configured cap. Programs can call `connecta.skill({ name })` and `connecta.skills(...)` as well as `connecta.skill(name)`, and the `execute_code` description states each host-call deadline truthfully when call and host-call timeouts differ.

Also breaking: `@zackbart/connecta-eve` now requires Eve `>=0.86.0 <0.87.0`, so Eve 0.84 apps upgrade Eve to 0.86.0 together with the helper. Eve 0.86.0 still pins undici 8.10.2, so pnpm apps rekey their override to `"eve@0.86.0>undici": "8.12.3"`; npm apps keep the same override. The rest of the release is contributor-facing: refreshed development dependencies, a slimmer test suite, consolidated internals and trimmed documentation, with no runtime behavior change.

### Added

- Add `execute.maxResultChars`, the serialized characters an `execute_code` program may return before Connecta stashes the return behind a paging notice. The default stays 24,000; values from 4,000 to 1,000,000 are accepted, and anything else fails at construction. Emitted text shares the configured cap, and the paging notices that `execute_code` and direct calls return ask for pages sized to it instead of a fixed 3,829 bytes, never more than the stashed call's `maxResultBytes` or the 32 KiB bridge ceiling. A connector whose cap is below 3,829 bytes now gets a notice asking for the page size it actually serves. `describeConfig()` and the operator settings report it. Stash pages still obey each call's `maxResultBytes`. Connecta has no response-size limit, so keep the cap below what every client accepts: Claude Code passes at most 50,000 characters of text.

### Changed

- Accept the shapes models copy from the top-level `skills` tool into programs. `connecta.skill({ name })` now works like `connecta.skill(name)`, and `connecta.skills` is an undeclared alias of `connecta.skill` with the same host-call accounting, so neither costs a failed run. Any other argument fails `invalid_args` naming `connecta.skill("usage")`. The `execute_code` description, the server instructions, the usage guide and the program-error hint now show the in-program form `connecta.skill("usage")` and call the top-level one the skills tool, instead of giving `skills({ name: "usage" })` beside the guest API.
- Consolidate internal helpers and remove unused code without changing runtime behavior.
- Trim historical narration and duplicate procedures from documentation, correct contributor evidence references, and remove unreferenced eval baselines.
- Refresh development dependencies: TypeScript 6.0, Vitest 5 with Vite 8.3, `@cloudflare/vitest-plugin` 1.4 (renamed from `@cloudflare/vitest-pool-workers`) with Wrangler 4.151, Playwright 1.64, and current oxlint, oxfmt, knip, esbuild, tsx, React and Radix releases, in core and the Eve helper. Published dependency and peer ranges are unchanged, and deployments need no change.
- **Breaking:** `@zackbart/connecta-eve` now requires Eve 0.86 (`>=0.86.0 <0.87.0`) and is tested against Eve 0.86.0; Eve 0.84 apps must upgrade Eve to 0.86.0 together with the helper. Eve 0.86.0 still pins undici 8.10.2, so pnpm apps rekey their override to `"eve@0.86.0>undici": "8.12.3"`; npm apps keep the same override.
- Contributor test suite slimmed: about 100 regression, lifetime, parity and meta-guard suites are removed, and workerd now runs only the suites that need real Workers bindings or isolates. No runtime behavior changes.

### Fixed

- The `execute_code` description no longer overstates the deadline of `connecta.result`, `connecta.skill` and `connecta.read`. When `calls.defaultTimeoutMs` differs from `execute.hostCallTimeoutMs`, it states both, for example `Limits: 20 host calls, 10 writes, 25s/call (15s result/skill/read).`, instead of advertising the call default for every host call. Enforcement is unchanged; deployments without `calls.defaultTimeoutMs` see the same `15s/host call` text as before.

### Removed

- **Breaking:** Remove the pre-layout-3 OAuth grant converter and cleanup, Workers KV → D1 copy APIs/types/script, and Node JSON-state import API and `connecta migrate-state` command. Retired pause, identity, grant, and trust options still fail construction as ordinary unknown options, without migration hints. Before upgrading, deployments with old state must upgrade through 0.37.1, run `copyKvToD1` or `migrate-state` as needed, and open every OAuth grant once on that version. Old OAuth grants otherwise require fresh consent; old KV/JSON state is not imported. Follow `documentation/migration-retired-layouts.md` for verification and recovery.

## 0.37.1 — 2026-10-28

0.37.1 is a patch release of fixes and request-path performance work. It needs no configuration change, and deployments on 0.37.0 can upgrade in place. One type change is additive: connector status gains a `per_caller` state, so code that switches exhaustively over status states must handle it.

The headline fix is #1118: `execute_code` could return `hostCalls.failed` (and other numbers beside a redacted string) as `"[redacted]"`, which broke the tool's own output schema, so MCP clients that validate structured content rejected the whole result. Redaction now keeps a number unless it still holds part of a registered form after the strings around it are replaced, and Connecta's own counters are attached after redaction. Redaction also now rechecks a lane after every placeholder replacement until nothing changes, and typed arrays no longer hide a run split across them and their neighbours, so the documented guarantee holds in those corners too.

If a remote MCP connector forwards the admitted principal (`auth.principal`), its resolver's token is registered as a credential, and every eight-unit run of it is withheld from agent output for that request. Return an opaque reference, such as the principal id or a signed assertion, never an email or anything containing the deployment's own domain or names.

Security: a remote MCP OAuth challenge naming protected-resource metadata on a different origin from the connector URL, whether in the challenge or cached from an earlier grant, is now refused before any fetch.

Reliability: OAuth refresh commits are bounded when storage stalls; a connect that straddles an OAuth Restart can no longer act in the newer epoch; executor permits are released when result stashing stalls; timed-out listen candidates and expired connector waiters no longer hold or receive admission; SQLite and D1 reclaim expired rows written by compare-and-set; request-token resolver failures show as `auth_required` in status; the MCP body bound holds on Node 24 and later; and a search in the same request sees catalog changes Connecta itself made.

Operator pages: a principal-forwarding `remoteMcp` connector no longer shows "Authorization needed" when its calls work. The page checks it as the admitted operator, under the same `accept` policy as a call, and a check with no caller reports the neutral `per_caller` state. Cloudflare Access deployments no longer send an admitted browser a sign-in challenge when Access verification context is missing, as seen on fresh isolates; they answer a retryable 503 and log a classified reason for every operator 401. Startup no longer warns about missing OAuth state checks for connectors that never exchange a code, and operator status and config requests dispose workerd RPC results.

Performance: each `execute_code` response is scanned for secrets once instead of twice, repeated searches in a request reuse one lexical index, and responses with no registered secrets skip JSON re-serialization at the MCP route. The root bundle cap rises to 407,000 B gzip to cover these fixes.

### Changed

- Run one envelope redaction scan per execute_code response at the operation boundary, after write accounting and before attaching Connecta’s host-call counters.
- Reuse private lexical search snapshots within a request and safety view, cloning only selected definitions before returning discovery results.
- Return MCP response body text untouched when the request has no registered secrets or unregistered private values after the body is fully read, avoiding unnecessary JSON parsing and serialization.
- Raise the root bundle gzip cap from 404,500 to 407,000 B for the 0.37.1 fix set.

### Fixed

- Keep numbers when replacing an adjacent string breaks their credential match, while still withholding numeric credential runs. Recheck retained numbers after each whole-number replacement so new marker seams cannot expose credential fragments; an incomplete check withholds every originally touched number. Attach execute_code host-call counters after its final redaction so the counters remain integers. Document opaque principal-forwarding tokens and their request-wide redaction.
- Bound downstream OAuth refresh commit and cleanup so stalled storage settles the flight, releases the owner partition, and reports an unknown outcome while preserving spent-token fencing.
- Keep remote MCP authorization starts and status checks bound to the successful connection's OAuth epoch, so a concurrent Restart supersedes the older attempt instead of letting it read the replacement grant or publish consent there.
  
  Explicit starts after a passive status check or call in the same request scope can still initiate consent without widening the cached connection's authorization permissions.
- Reclaim expired SQLite and D1 rows during mutating `compareAndSet()` calls with the same bounded sweep as `set()`, preserving atomic comparisons and their results.
- Report request-token and principal resolver authentication failures as `auth_required` in remote MCP status without exposing resolver error messages.
- Keep MCP listen-candidate body reads within their existing bound on Node 24 and later by avoiding an extra buffering pipe when attaching the request-local signal.
- Release executor permits when result-stash storage stalls. Bound reservation and result processing by their deadlines and request cancellation, including final program-return paging after executor release, while preserving successful write accounting and refusing to replay completed writes.
- Withdraw fallback admission waiters when a header-named subscriptions/listen candidate reaches its request deadline, preventing ended requests from being admitted later.
- Refuse expired connector call admission waiters before granting a permit, even when the event loop delays their timeout callback.
- Revalidate request-retained catalogs using in-process catalog invalidation and credential mutation fences, without storage reads on unchanged repeat searches, replacing derived search indexes when a fence changes.
- Keep typed-array, DataView, and ArrayBuffer numbers adjacent to neighbouring leaves during redaction, while checking their byte views separately and withholding binary whose bytes or numbers hold a match.
- Report principal-forwarding remote MCP connectors truthfully on the operator page: check as the admitted operator under the same caller policy as a call, and show actual downstream failures without a deployment-secret diagnosis or fix prompt. Checks without an admitted caller return the non-error `per_caller` state ("Authenticates as each caller; verified on use."). Adding `per_caller` to the public status union is an additive type change; exhaustive status consumers must handle it.

  Operator observations are isolated by an opaque admitted viewer key, including same-role Cloudflare Access identity changes during pending probes.
- Return retryable 503s when Cloudflare Access verification context is unavailable for an assertion-bearing request or its trusted AUD is unusable, including on a fresh instance. Keep admission closed until Access supplies verified human identity, and log classified, non-secret facts for unavailable verification and every operator 401.
- Warn about missing OAuth state verification only for connectors that declare code-exchange support. Dispose remote MCP RPC responses at the request boundary, including operator configuration and status probes.

### Security

- Refuse remote MCP OAuth challenges whose protected-resource metadata URL is outside the configured resource origin before fetching metadata. Discard foreign cached resource metadata before SDK discovery, including callbacks and flows without challenges, and keep challenged hosts out of refusal messages. Same-origin paths, including Google's per-tool metadata, remain accepted.
- Recheck redaction lanes until replacements stop creating credential runs beside placeholders, withholding every unchecked seam participant when the shared work budget cannot finish. Include omitted error numbers, whole error names, whole JSON strings and walk-time scalar placeholders in the returned projection. Check typed arrays' returned byte numbers and original element numbers in separate projections with the same neighbours.

## 0.37.0 — 2026-10-27

Connecta 0.37.0 lets a `remoteMcp()` connection reach a trusted first-party downstream as the caller Connecta admitted, with no per-person OAuth. Request auth's new `principal` option gives the token resolver that caller's reference: people by default, and declared agents only with `accept: "human-or-agent"`. The new optional `fetch` carries all of the connector's MCP traffic, for example through a Workers service binding to a sibling Worker. The downstream must accept a forwarded identity only on its binding entrypoint or behind a verified signature. Operator status checks carry no caller, so a principal-forwarding connector reports `auth_required` on the operator pages even when calls succeed.

Concurrent programs on Workers no longer fail with "Cannot call this AsyncLocalStorage bound function outside of the request in which it was created." Queued `execute_code` programs, MCP requests, connector calls and OAuth refresh waiters now resume in their own request. `workerExecutor()`'s default queue deadline rises from 5 to 60 seconds, so a queued run can wait through one default guest deadline. Queue plus run time can approach two minutes, so clients should allow deadlines to match. The pool is per isolate, as before.

The operator UI no longer probes every connector twice on each page load. Maintainer admission now reads stored observations only. Each connector is then probed once, independently, and refreshes and recovery touch only the connectors involved. A slow refresh keeps the last snapshot visible as stale instead of blanking the page. The default `GET /ui/api/config` response is unchanged for other consumers.

Remote MCP OAuth now decides status and consent from the stored grant. Top-level `headers` values are no longer redacted as sent secrets. Nothing here is breaking. Deployments that use neither principal forwarding nor custom `fetch` need no configuration change, but should review the longer queue deadline. The root bundle cap rose to 404,500 B gzip in #1110.

### Added

- Let `remoteMcp()` reach a trusted first-party downstream as the admitted caller. Request auth's new `principal: { accept, token }` gives the resolver the admitted person's `{ kind: "human", namespace, id }`, and declared agents only with `accept: "human-or-agent"`. Every other caller is refused with `auth_required` before resolving. Arguments, programs and headers cannot change the principal, and a different principal never reuses a client. An optional `fetch`, such as a Workers service binding, carries all of a connector's MCP traffic under the configured URL's HTTPS, redirect and origin rules; it cannot be combined with OAuth. Existing auth modes are unchanged.

### Fixed

- `remoteMcp()` top-level `headers` values are no longer treated as sent secrets. Every call in a code-mode program now reaches the downstream with arguments equal to a header value intact, instead of `[redacted]` after the first call, and results, catalogs and errors that echo a header value return it unchanged. `auth` headers and other credentials are still registered and redacted as before.
- `remoteMcp()` OAuth now decides on the owner's stored grant rather than on a healthy handshake. A downstream that answers `initialize` and `tools/list` without credentials and challenges only `tools/call` (Google's hosted BigQuery MCP, for one) no longer reports "Already authorized": with no grant, Connect, Restart, a start after Disconnect, and `authorize_connector` start consent from the resource's RFC 9728 metadata and return its URL, and the operator status and UI report `auth_required` until a grant exists. An existing grant still reports `ok` without starting a new flow.
- Resume a queued `execute_code` program, MCP request, connector call or OAuth refresh waiter in its own request, whichever request released the slot or finished the refresh. On Workers with compatibility date 2025-06-16 or later, workerd's September 2026 releases refused that cross-request resume: the releasing program failed with `Executor failed: Cannot call this AsyncLocalStorage bound function outside of the request in which it was created.`, and the queued one later hit `Executor admission timed out`. A slot granted just before the executor or call admission closes is given back and refused with `executor_closed` (or the call-admission `closed` refusal), so no program or call starts after shutdown. QuickJS host calls now also run in the async context of the request running the program, not the request that spawned its warm child. `workerExecutor()`'s default queue deadline rises from 5 to 60 seconds, so a queued run can wait out one default guest deadline; the pool remains two runs and eight queued per isolate, and `admission` still replaces the defaults. Queue refusals remain `executor_overloaded` with `retryable: true` and `retryAfterMs`.
- Admit maintainer pages without live connector probes, load each connector once with its complete catalog and auth controls, scope refresh and recovery to affected connectors, and keep the last maintainer snapshot visible when admission becomes stale.
  
  Discard queued reads withheld by stale admission without showing sign-in, and fence connector reads again when credential or OAuth mutations settle so follow-ups observe post-write state.

## 0.36.2 — 2026-10-27

Connecta 0.36.2 makes Google's hosted MCP servers, such as BigQuery, usable through generic `remoteMcp()` connections. The new `@zackbart/connecta/google` entry mints Google service-account tokens for request-local auth, so agent pools can share a service-account connection without a browser consent. The service account acts as itself, or as a Workspace user when a delegation subject is given. A rejected token is dropped and re-minted for the next request; dispatched writes are never replayed.

Remote MCP OAuth connections can now add browser-only authorization parameters with `auth.authorizationParams`. Personal Google connections set `access_type: "offline"` and `prompt: "consent"` to receive refresh tokens. Protocol and security fields are reserved, and changing the parameters requires reconnecting. API OAuth keeps its existing `authorizationParams` validation.

Both additions are opt-in. Deployments that do not use them need no configuration change. The root bundle cap rises to 403,500 B gzip to fit the new validation. Live Google sign-in and BigQuery calls have not been exercised with deployment credentials.

### Added

- Mint Google service-account tokens for generic remote MCP request auth through `@zackbart/connecta/google`, with optional Workspace delegation and rejected-token cache invalidation.
- Let remote MCP OAuth connections configure browser-only authorization parameters, including Google's offline-access and consent settings. Protocol and security fields, including `response_mode`, are reserved in every case variant; changing remote MCP authorization parameters requires reconnecting. API OAuth keeps its existing `authorizationParams` validation.

## 0.36.1 — 2026-10-27

Connecta 0.36.1 adds read-only Granola workspace API access and lets Eve agents select a pool before each model call. Pool changes keep guidance caches separate and prevent replay of parked calls against a different pool. Existing static-pool configuration and public provider tools keep their behavior.

The contributor checks now center on real Node/Workers, browser, persistence and installed-package journeys. Every PR runs browser, audit, Eve and Docker package checks. This patch requires no deployment configuration migration. Granola operators supply a workspace key; Eve pool selectors are optional.

QuickBooks invoice updates remain unavailable while their delivery contract is unresolved. The workload validation recipe is reproducible locally; live validation requires separate authorization and is not claimed by this release.

### Added

- Let the Eve helper choose a pool before each model call with an app-owned selector, fence parked calls after pool changes, and cache instructions and failure backoff per endpoint. Instruction requests also accept a custom client name.
- Add a read-only Granola workspace API provider for meeting notes, details, paginated transcripts, folders and spaces, with encrypted shared credentials and the standard operation search/details/read surface.

### Changed

- Add a locally reproducible Eve 0.84 workload fixture with independently verified audience-exchange controls and retained server cancellation receipts, and clarify that custom-audience workload tokens are refused. Live validation still requires separate authorization for disposable resources. Verify the standard 2 GiB Fluid resource preset and require confirmed cleanup even when evidence persistence fails.
- Replace invariant/spec test-title bookkeeping with executable evidence file
  references and the existing stateful behavior journeys. Require installed-package,
  generated-deployment and Docker smoke in the shared CI build job, with browser,
  audit and real Eve compatibility on every PR. Remove the path classifier,
  duplicate package workflow and completed migration's cross-commit exemption guard.
  Keep focused runtime probes, provider contracts, build/declaration checks and the
  single fail-closed `check` status.
- Remove completed provider-migration exemptions, legacy generator fixtures and
  unused internal list/guide adapters. Consolidate contributor provider and release
  workflows around the current standard without changing public tools or guides.
- Replace lower-layer operator, configuration and storage test mirrors with real browser, SQLite restart and deployed Node/Workers persistence journeys. Preserve focused SQL rollback, expiry, isolation, secrecy and cancellation probes.
- Replace redundant auth, write, privacy and runtime test matrices with real HTTP/MCP identity, one-send recovery, secrecy and socket-cancellation journeys. Require prompt downstream closure and admission release after client cancellation, before the ordinary request deadline. Retain focused security and lifetime fault probes without changing runtime behavior or public APIs.
- Clarify why QuickBooks invoice updates remain unavailable: sparse field preservation and request IDs do not establish email suppression for existing send-ready invoices. Record the authoritative contract gaps and a proposed unsent-only update for further review; no accounting write surface is added.
- Replace the remaining catalog-wide provider failure sweep and redundant
  provider/HTTP agreement checks with shared stateful outcomes and real HTTP
  failure/recovery journeys. Retain vendor-specific privacy, MIME, ownership,
  revision, physical-send and lifetime fault probes; remove five internal paging
  helpers used only by the retired tests and private exports hidden by the old
  source scan. Require successful, complete delivered reconciliation data for the
  Tithe.ly cancellation journey; failed, empty, malformed and incomplete replies
  cannot establish recovery. Public provider behavior is unchanged.

### Fixed

- Use permanently unreachable loopback port zero for native transport-failure probes so later test servers cannot answer them. Verify each platform's native connection error while preserving Node/Workers write-outcome, retry, reset and abort assertions.

## 0.36.0 — 2026-10-27

Connecta 0.36.0 adds a maintained QuickBooks Online Accounting provider for one fixed sandbox or production company per connector. It offers company identity, bounded record searches, individual records and hierarchical financial reports, with contact details and payment credentials withheld. Deployments can opt into customer creation, sparse customer naming updates and unsent US service-invoice creation by setting `readOnly: false` on the connector. Writes need a stable request ID and are never replayed automatically; the API hatch stays read-only, and invoice updates remain unavailable. See [QuickBooks Online](https://github.com/zackbart/connecta/blob/v0.36.0/documentation/providers.md#quickbooks-online).

Static API OAuth gains two options used by QuickBooks and available to any `api()` connector: fixed callback parameters that must match before code exchange, and a trusted revocation endpoint with form or JSON framing. Connectors that don't configure them keep their behavior. Separately, the shared OAuth refresh coordinator now handles vendors that return unchanged refresh-token bytes after a successful refresh. This applies automatically to every OAuth connection, remote MCP included, with no setting.

`@zackbart/connecta-eve` now targets Eve 0.84 (`>=0.84.0 <0.85.0`), which is a breaking change for helper users. Upgrade the Eve app to 0.84.0 together with the helper, and retarget its undici override from `eve@0.83.0>undici` to `eve@0.84.0>undici` (Eve 0.84.0 still pins undici 8.10.2). The helper's two agent files need no edits. Endpoint instructions are now fetched once per turn through Eve's memo, and a cancelled turn no longer delays other sessions' fetches. See the [package guide](https://github.com/zackbart/connecta/blob/v0.36.0/packages/connecta-eve/README.md).

The operator UI build is smaller, with no change to pages or styles. The remaining entries are contributor-facing: retired characterization goldens and provider test mirrors in favor of outcome checks, archived historical evals, and a required outcome-eval CI job. Deployments without QuickBooks or Eve agents can upgrade without changes. No database conversion or token rotation is required.

### Added

- Static API OAuth can require fixed callback parameters, refusing missing, duplicate, or mismatched values after state verification and before issuer validation or code exchange.
- Document maintained API sources and the generated read/write tool inventory for every provider, linked from the README and provider setup guide.
- Add a QuickBooks Online Accounting API provider for one fixed sandbox or
  production company: company identity, bounded record searches, individual
  records and hierarchical financial reports, with shared OAuth and a restricted
  read hatch. Contact details and payment credentials remain withheld; public
  SyncToken record versions remain available.
  
  Support successive coordinated OAuth refreshes when a vendor returns unchanged
  refresh-token bytes after a successful commit. Static API OAuth can configure
  a trusted revocation endpoint and form or JSON request framing; QuickBooks
  disconnect revokes the latest grant after local removal. Malformed query and
  report payloads fail instead of appearing as empty accounting results.
- Add explicitly enabled QuickBooks Online customer creation, sparse customer naming updates and real unsent service-invoice creation for US companies and USD customers. The connector remains read-only unless deployment code sets `readOnly: false`; the API hatch remains read-only. Writes require a stable request ID and are never automatically replayed. Invoice creation fixes email status and disables online payment options; invoice updates remain deferred pending safe preservation of existing delivery/payment settings.

### Changed

- Keep Google Discovery source evidence once per provider and derive normalized OpenAPI in memory. Remove duplicate raw test fixtures and retained conversions while preserving compiled indexes, reviewed safety and frozen measurement digests.
- **Breaking:** Move `@zackbart/connecta-eve` to Eve 0.84 (`>=0.84.0 <0.85.0`). Upgrade the Eve app to 0.84.0 with the helper and retarget its undici override to `eve@0.84.0>undici`. Endpoint instructions use Eve's function-form `defineDynamic` and keep one result per turn in Eve's memo, app auth declares `principalType: "app"`, and `approval` accepts Eve's approval configurations as well as policies.
- Validate QuickBooks accounting reads, OAuth persistence and privacy through shared Node and native Workers outcome journeys. New provider behavior uses executable outcomes instead of characterization goldens (#1072, #1079).
- Exercise opt-in QuickBooks customer writes and unsent service invoices in required outcome checks and both deployment smokes, including concurrent version conflicts, ambiguous-response reconciliation, privacy and one physical send per intent.
- Remove unused private REST and Google provider migration adapters and their exclusive regression coverage. Maintained provider tools, public exports, and hosted-selector migration errors keep their current behavior.
- Replace redundant provider catalog, schema, adapter and kit/core comparison tests
  with shared stateful provider outcome tasks and a real HTTP hostile-acknowledgement
  journey. Retain provider-specific algorithms, privacy, physical-send and native
  fault coverage; provider runtime behavior and public fixtures remain unchanged.
  Read outcomes require requested facts to reach the agent, with data-loss
  controls that keep vendor calls and the expected answer intact.
- Slim the operator UI build by removing redundant Query and Tailwind layers, unused Button Slot support, and duplicate browser-only server emissions. Preserve the public page type, authored styles, local fonts, and identity-scoped read cancellation.

### Fixed

- Contributor evals: `eval:agent` now exits nonzero unless every declared trial ran once, completed normally and passed, so failed, errored, timed-out, interrupted, skipped, missing, duplicated and stopped trials fail the batch. `eval:smoke` provisions the Node template with `rotate-token local-machine`, reaches `/agent/local-machine`, runs `connecta doctor`, claims no write where no write-capable tool exists, and runs the Worker targets with the example's own compatibility date and flags. A new required `eval:outcomes` command and CI `behavior` job grade seven scripted outcome scenarios and their no-false-pass controls. No package behavior changes.

### Removed

- Archive redundant REST eval regrades, invalid initial diagnostic batches and obsolete 0.24/0.25 measurements in Git history, preserving failure notes, exact-file hashes and immutable recovery links. Retain raw live and review-round evidence and the selftest's 0.29 baselines (#1072).
- Retire the migration-only provider characterization snapshots, capture engine,
  source controls and self-tests. Keep behavioral failure, privacy, physical-send
  and request-lifetime coverage, with compact HTTP/QuickJS privacy journeys for
  credential echoes in newly returned vendor fields.
- Retire completed schema-preload, index-compaction, Effect evaluation, and Worker-disconnect experiment artifacts from the source checkout. Architecture conclusions retain immutable links to historical evidence. Remove release-note inputs already preserved in the changelog; future release narratives use temporary files before assembly into `CHANGELOG.md`.

## 0.35.0 — 2026-10-26

Connecta 0.35.0 brings the provider kit and standard agent surfaces to all 15 maintained providers. Operation search and details expose reviewed API contracts without reading account data; indexed read and write tools complement the retained named tools. Gmail keeps its reviewed exception: draft writes use named tools and sending remains unavailable. Results use consistent list envelopes, narrowing `fields`, signed continuations and truncation paths. The [provider migration guide](https://github.com/zackbart/connecta/blob/v0.35.0/documentation/provider-migration-0.35.md) maps every renamed or removed tool and argument, including retired `raw`/`select` arguments, list keys, paging inputs and wrappers replaced by indexed operations. Update saved programs, pool grants, classification entries and deployment instructions before upgrading, and restart old continuations where the guide requires it.

Pools can opt into a native tool surface for clients with their own tool search, retaining the same classification, scope and invocation enforcement. Native pools include `execute_code` by default; code-off pools provide `read_result` for bounded result paging. The separate `@zackbart/connecta-eve` helper supplies an Eve connection, endpoint instructions and an optional host write gate. Explicit Vercel workload bindings can admit declared agents without separately provisioned Connecta tokens. Existing agent tokens remain supported. See [native tools and Eve agents](https://github.com/zackbart/connecta/blob/v0.35.0/documentation/meta-tools.md#native-tool-surface) and [Vercel workload credentials](https://github.com/zackbart/connecta/blob/v0.35.0/documentation/auth.md#vercel-workload-credentials). The helper requires Node 24 and Eve 0.83.x. Eve 0.83.0 apps need their own undici 8.12.3 override; the repository's development override does not ship with the helper. Its [package guide](https://github.com/zackbart/connecta/blob/v0.35.0/packages/connecta-eve/README.md#eve-0830-dependency-override) gives the operator steps.

Write outcomes now follow the whole logical call's dispatch evidence (H1). A dispatched write with an uncertain result is non-retryable and requires reading the target before another write; a later refusal or caught program error cannot erase earlier uncertainty. Source or effective write classification prevents automatic replay. Signed continuations also bind the admitted caller and pool owner when downstream identity varies by caller, refusing cross-caller continuation before dispatch. Security fixes strengthen credential withholding, response safety, authentication bounds, OAuth state and cancellation while keeping activity records free of request and response payloads.

The core now composes storage, registry and calls, authentication, executors, remote MCP and upward MCP orchestration through native Effect programs. HTTP routes use cached public Effect HttpRouters, and SQLite/D1 execution uses public Effect SQL services. The published API still returns Promises and retains existing database formats. The pinned modern and legacy MCP SDK adapters remain the protocol implementations; this release does not adopt Effect McpServer or add MCP Apps, Tasks, prompts or subscriptions.

On Node, `listen()` from `@zackbart/connecta/node` installs the owned sender for every maintained-provider request, reads included, remote MCP writes, and downstream OAuth token, registration and revocation POSTs. Install the template's exact optional peer, `undici@6.29.1`. A Node host serving `connecta.fetch` without `listen()` refuses maintained-provider writes, reviewed POST reads, remote MCP writes and those credential POSTs before sending; these paths worked in 0.34.1. The sender connects directly by default or through an explicit HTTP(S) CONNECT `proxy` option on `listen()`. It ignores ambient proxy variables and host dispatchers. Remote MCP reads and OAuth discovery GETs retain native fetch and need their own host proxy policy. An uncertain OAuth refresh requires fresh authorization rather than replaying the spent token. Shutdown closes unused connections and active connections as their responses finish, including SSE. See [Node deployment requirements](https://github.com/zackbart/connecta/blob/v0.35.0/documentation/deploying.md#start-on-node).

Authenticated MCP request bodies now default to a 4 MiB limit on every endpoint. Node's separate pre-auth buffer drops from 10 MiB to 4 MiB; deployments accepting larger bodies must configure both limits. Discovery can find API-only capabilities through bounded operation vocabulary, ranks exact resources across versioned namespaces, and preserves vendor summaries beside a separate reviewed `refusal` field. Planning Center exposes reliable page totals and respects excluded applications in discovery. Vercel connections can opt into a deployment-owned team pin. The operator UI lists OIDC-only agents and bounded last-seen observations. These additions retain existing classification, caller scope and one-attempt write rules.

The maintained Infisical, Notion and Mixpanel API providers and their package subpaths are removed. Replace Notion and Mixpanel with generic `remoteMcp()` connections to their hosted servers, then rediscover live tool names, schemas and permissions. Infisical has no packaged replacement; remove it or supply a deployment-owned connector. Hosted connections do not inherit removed providers' API coverage or value-safety projections. Vercel environment-variable `value` arguments are now `writeOnly`; hosts must treat them as private write inputs, and reads and write replies withhold their values. The [migration guide](https://github.com/zackbart/connecta/blob/v0.35.0/documentation/provider-migration-0.35.md) also covers response-media and numeric-path validation, changed error meanings and each provider's exact upgrade actions.

Deployments using unchanged tools can ignore unrelated provider mappings; deployments without the removed providers need no replacement connections. Existing pools keep the meta-tool surface unless configured otherwise, and deployments without Eve or Vercel-hosted agents need neither new integration. No database conversion or agent-token rotation is required solely for 0.35.0. Workers deployments do not need Node's transport peer or startup changes. Follow [Upgrade an existing deployment](https://github.com/zackbart/connecta/blob/v0.35.0/documentation/deploying.md#upgrade-an-existing-deployment) for the installed-package handoff.

### Added

- Find API-only capabilities through bounded operation vocabulary in catalog search, with owning API-search tools and existing visibility and safety filters (#997).
- Pin activity insert and retention rollback, schema initialization rollback, and retry recovery with execution-time failure tests on SQLite, proxied D1, and native Workers D1.
- Add the internal HTTP provider kit with declared vendor operations, typed tool builders, paging, reviewed operation hatches and validated provider construction. All 15 maintained providers use this kit in 0.35.0; their standard agent-surface changes are listed in the provider migration guide.
- Add characterization goldens for every maintained `api()` provider: catalog, fixture-call requests (exact JSON body bytes included) grouped into causal steps with delivered-answer frontiers under a virtual clock installed before provider imports, with compact prefix frontiers and independently captured canonical/reverse answer orders, and results, failure mapping (including transport timeouts and a vendor error that echoes credentials), token-exchange and consent requests with decoded JWT claims, and sent-secret echo redaction across raw, percent, base64, base64url, `\u`-escaped and HTTP Basic encodings, compared byte for byte on Node and Workers independent of request scheduling, with explicit rejection of unsupported asynchronous sources and ambiguous concurrent reply fixtures, with `pnpm run goldens:update` to regenerate them.
- `clerkAuth({ organizationId })` lets one Clerk instance serve many deployments, one Organization each. Only that Organization's members are admitted, on MCP OAuth tokens (JWT and opaque) and operator sessions. Membership confirmed with Clerk's Backend API is the only organization rule: organization claims in tokens and sessions are never read. Each answer is cached per Organization and user for 60 seconds from the start of its lookup (30 for a non-member). An answer is cached only if no lookup that started later has already cached one, so an older answer never replaces a newer one, and, assuming no unseen clock rollback within the TTL window, a removed member is refused from 60 seconds after removal even while their access token is still valid. An unseen rollback within that window can extend admission beyond 60 seconds of elapsed time. The cache trusts an answer only while the clock reads between its lookup's start and the end of its TTL, so a step forward ends it early, a step back before the start ends it, and an answer found expired is never revived. Each request runs and owns its own lookup, as Workers require, and a caller that leaves cancels only that lookup. A failed, redirected, oversized, or timed-out lookup refuses admission and is not cached, and every lookup ends its Backend API request and body on every outcome. In organization mode a JWT's issuer and subject, and a session's, must be this instance's and match the looked-up user. Organization roles grant nothing; maintainers and pool members stay in code. Organization mode requires resource-bound tokens, so a nonempty `allowedOAuthClientIds` throws at construction, as does a malformed `organizationId`. The Node template reads `CLERK_ORGANIZATION_ID`.

  Organization-mode Backend API reads (membership and extra opaque verification) are capped at 16 concurrent calls per isolate and two per identity, without sharing request-owned I/O or queuing. Excess calls and Clerk 429 backoff return retryable `503 organization_lookup_busy` with `Retry-After` and are never cached; valid membership cache hits still work. Backoff honors a bounded Retry-After (1–60 seconds, default ten). Operators must rate limit ingress against Clerk's shared per-instance quota. When the eviction floor suppresses a newer answer, it invalidates any older cached answer for that identity.
- Add `@zackbart/connecta-eve`, a separate Node 24 package for Eve 0.83 agents, with app-owned connections, rotating token sources, optional write approvals and cached endpoint instructions. Validate and release it alongside Connecta without adding Eve to core installs.
- Add shared Google Discovery compilation, verified source conversions, complete request-schema details, hatch binding, page-token handling and standard errors used by all six Google Workspace providers. The `allSuccessResponses` generator option collects response fields from every JSON 2xx contract when a provider opts in.
- Add a native tool surface for clients with their own tool search: a pool with `surface: "native"` lists each downstream tool as `<connector>__<tool>`, annotated read or write from its classification, beside `skills` and `execute_code` (or `read_result` with `executeCode: false`), and runs every call through the existing `call_tool` or `call_destructive_tool` path.
- Provider tooling now implements decision 0011's S.1. `providers:generate` writes `drift.json` version 2's `generated` block (operations, hosted names, evidence digests) and a guide's generated `## Conventions`, and refuses a provider past step 1 that breaks the `drift.json` rules or one past step 2 that breaks the guide rules. `defineProvider` accepts `blocks: { keys, select }` for a guide's `<!-- when: <key> -->` sections, which `ProviderContext.usageGuide` selects per connection, and `kit` facts for the provider kit to fill; `ProviderGuideBlocks` and `ProviderKitFacts` are exported types. `providers:check` reads version 1 and 2 records, reports a manifest operation no endpoint row records whether or not an endpoint check exists, and reports manual checks last verified more than 180 days ago; `providers:generate` and the standard suite refuse a version 2 record `providers:check` could not read, through the same validator. `providers:spec` reads `evidence/openapi.json` (and vendored `evidence/openapi.document.json`, whose digest the generated index records so `check:providers-generated` catches a changed conversion), writes `evidence/value-safety.json`, and reads value-safety absences from the table's `absent` field in `safety.ts`. Existing providers keep their current files until their step 1; no agent-facing output changes.
- Add Vercel OIDC workload credentials for declared agents. Bind an immutable team ID,
  project and allowed environments in deployment code; agent endpoints accept
  the verified workload identity alongside existing Connecta agent tokens.
- Record the Effect 4.0.5 HTTP router and MCP compatibility decision. Production
  HTTP routing uses public Effect HttpRouters; upward MCP retains the pinned
  modern and legacy SDK protocol adapters. Historical comparison fixtures were
  retired after the completed migration; focused production regressions remain.
- Add a reproducible real-Eve catalog contract probe through the 1,000-tool native cap, using the installed helper and a deterministic local model transport without paid calls.
- Support an explicit HTTP(S) CONNECT proxy in Node `listen` options, with confined proxy credentials and one physical attempt per owned send. Distinguish tunnel failure before destination dispatch from uncertain writes.
- Add an optional deployment-owned Vercel team pin across named tools, logs,
  uploads and hatch calls, with charged ownership checks and policy-bound cursors.
  Connections without a pin retain their teamId, slug and personal-scope routing.
  Pinned hatch discovery and the guide's refusal count reflect the team boundary
  without changing dispatch policy.

### Changed

- Consolidate redundant provider and harness test matrices and replace historical Effect migration scaffolding with focused production routing regressions, preserving provider goldens and unconditional invariant/spec enforcement.
- The Worker example now deploys with Alchemy. `examples/worker/alchemy.run.ts` declares the Worker, its vars and in-stack secrets, the D1 database (retained on `alchemy destroy`), the Worker Loader, the Worker-level Cloudflare Access application with Managed OAuth, and the `/agent/*` bypass application; deploy with `npx alchemy deploy --stage production`. `wrangler.jsonc` remains for `wrangler dev` only. Install `alchemy@2.0.0-beta.83`, `effect@4.0.5`, and `@effect/platform-node@4.0.5` exactly; the Alchemy CLI needs Node 24.11.1 or later. Never commit `.alchemy/` or `.env`: local state records secret values in plaintext. The example ships its ignore rules as `examples/worker/gitignore`, because npm strips `.gitignore` from packages; a copied deployment renames it to `.gitignore` before the first `git add`, which keeps `.alchemy/`, `.env*`, `.dev.vars*`, `.wrangler/`, and `node_modules/` out of git. Custom domains are not yet verified with Alchemy; verify a custom hostname before agents use it. A Worker already deployed with Wrangler moves once by adopting its resources, as the example README describes.
- Move operation and call state into internal Effect services, with Promise context views and explicit call and request teardown. Revoke nested calls when their parent ends so paused authentication cannot send after the outer call finishes.

  Refuse copied contexts that lack authority within an admitted request scope and auxiliary requests after request closure. Finish every revocation and cleanup step even when a signal facade throws, and detach child listeners on parent closure. Cancel closed calls' use of OAuth renewal while preserving coordinator completion once a refresh claim is submitted.

  Bind shared remote MCP renewal preparation to its initiating call until claim submission. Abort pending operation authentication, fetches and authorization-code exchange when their request scope is explicitly revoked, including operations without an external signal; refuse token writes from a late code response.

  Interrupt pending OAuth grant and catalog-epoch preparation when its owning call or request closes, including legacy migration, cleanup and vault reads. Preserve coordinator completion after refresh claim submission.

  Settle complete Promise views and connector operations at their call or request boundary, including paused credential resolution, cryptography and response cleanup. Keep auxiliary work request-owned and preserve write settlement and submitted renewal ownership.

  Keep concurrent operator probes in separate scopes so a failed row cannot revoke live siblings.
- Guard the internal Effect HTTP client with an owned Node dispatcher and share bounded transport policy and refresh-once OAuth grant use across both transports. The Node template installs the optional undici peer. Request headers consistently override constant headers regardless of their field-name casing. Write reservations and OAuth replay use the core's positive-read rule: only positively classified GET/HEAD requests without method-override headers can replay; reviewed POST reads and auxiliary labels do not bypass the write guard.
- Establish the internal HTTP kit's tagged failure mapping, bounded vendor facts and served-answer provenance. Blocked resends preserve the original attempt's verdict; write outcomes remain decided by the core. Maintained providers retain their existing wire behavior.
- Run the Tithe.ly provider on the internal HTTP provider kit, with its tools, credential probe, failures and hatches unchanged for agents. On Node, its writes now need the owned transport that `listen` from `@zackbart/connecta/node` installs, as every kit write does; a blank `title` is refused at construction like every other provider's.
- **Breaking:** Standardize Breeze's agent surface for 0.35.0. `breeze_api_get` becomes `breeze_api_read`; `breeze_api_mutate` becomes `breeze_api_write` with `method: "GET"`. Query name/value arrays become objects, `*_json` values must be JSON strings, and `{ result }` becomes `{ status, data, page? }`. Indexed search/details are added; unindexed paths, unreviewed parameters, reads through the write hatch and non-JSON successful hatch replies retire. Remove `raw` and use `fields` or the read hatch. Person-write profile `fields` becomes `values`. `list_calendars`, `list_forms`, `list_form_fields`, `list_form_entries`, `list_volunteers`, `list_volunteer_roles`, and `list_account_log` move to their indexed read operations; `assign_tag`, `unassign_tag`, and `record_check_in` move to their indexed GET write operations. Removed form `archived` becomes query `is_archived`; log `userId`/`includeDetails` become `user_id`/`details` (`limit` stays `limit`). Tag assignment and check-in now require write approval on every hatch call. Trailing-slash paths are refused. People hatch limits must be whole decimal counts from 0 to 1,000 before dispatch. Named list keys (`people`, `fields`, `tags`, `events`, `attendance`, `contributions`, `funds`) become `items` with `page`; contribution `count`/`totalAmount` retire in favor of client reductions. Local list windows gain `limit`/`cursor`; people cursors become opaque and final pages omit `nextCursor`. Event `truncated: true` becomes `truncated: ["items[]"]`. Named person writes return `{ ok: true }` when the vendor acknowledges without a record. Calendar secrets remain removed. See the Breeze section of the 0.35 provider migration for exact replacement paths and arguments.
- Support non-secret resource headers on generic remote MCP connections and deployment classification overrides of read, write, or hidden. Missing runtime tools leave overrides dormant with one operator warning per catalog change; static typos still fail construction. Preserve source classification from verified provider reviews or server annotations so a write-to-read override cannot permit automatic replay after OAuth renewal, transport or authorization recovery, or program re-runs. Ambiguous dispatched failures remain non-retryable with unknown outcomes, including timeouts and cancellation.
- Move Breeze onto the provider kit while preserving its characterized tools, guide, requests, and responses. Add reviewed, bounded text-body contracts for vendors that return text.
- Move Overflow onto the shared HTTP provider kit while preserving its existing tool and guide contracts.
- Migrate Planning Center onto the provider kit while preserving its tools, requests, results, and usage guide.
- Move Cloudflare's API-token and Global API Key connectors onto the provider kit while preserving their tool catalog, guide, requests, results, pin confinement and characterization goldens. Record REST and GraphQL envelope contracts in the provider evidence.
- Move Stripe API calls onto the provider kit while preserving its tools, guide, pinned operation index and reviewed value safety.
- Move Vercel onto the provider kit while retaining its tools, guide, request bytes and value-safety review. Bounded success reads cancel unread streams and retain the shared redaction and failure boundaries.
- Move Google Docs onto the provider kit through the shared Google Workspace layer, keeping its tools, schemas, guide, document rendering, requests, revision guards, and create-recovery advice. Each create and optional initial-text write has its own fixed, single-send step. Reviewed public JSON field names remain available to the renderer while private values are redacted before text normalization.
- Google Drive runs on the shared Google provider kit, preserving its tool catalog, guide, request framing, and bounded content results.
- Move Gmail onto the shared Google provider kit while retaining its draft-only tools, catalogs, MIME requests, projections, guides and bound cursors. Track auxiliary lookups separately from draft writes when reporting whether a draft write was dispatched. Sanitize decoded Gmail bodies and attachments before truncation while retaining their original byte-size checks.

  Keep multi-request Gmail reads working when served as writes, validate large encoded bodies without overflowing the regex stack, and refuse draft replacement when redaction hides an attachment's disposition or a header name.
- Move Google Forms onto the provider kit through a shared Google Workspace layer: the delegated service-account token is a machine grant, Google's failures map through one vendor table, and Forms keeps its tools, guide, requests, cursors, results and characterization goldens. A read refused with HTTP 401 is still replayed once with a fresh token, and a write is still never resent.
- Move Google Sheets onto the provider kit through the shared Google Workspace layer, preserving its tools, guide, A1 requests, paging, results, and write recovery advice.
- Move Google Slides onto the shared Google Workspace provider kit, preserving its tool catalog, revision-checked edits, digest-bound paging, and create recovery advice.
- Move GitHub's six REST tools onto the provider kit while preserving GitHub App scopes, lazy installation-token renewal, tool annotations and result envelopes.
- **Breaking:** Standardize Church Community Builder's v2 JSON/OAuth tools. Rename `ccb_api_get`
  to `ccb_api_read`, `ccb_api_mutate` to `ccb_api_write`, and the old data-search
  `ccb_api_search` to `search_records`; `ccb_api_search` now searches an offline
  operation index and `ccb_api_details` exposes its contracts. Replace named-list
  `page`/`perPage` with enum `limit` (25/50/75/100, default 25) and signed `cursor`,
  return `items` and standard page metadata with optional exact vendor `total`, remove `raw`, add validated `fields`
  and standard `truncated` envelopes. Remove `list_forms`, `list_form_responses`,
  `list_processes`, `list_queues`, `list_queue_individuals`,
  `list_scheduling_categories`, `list_schedules`, `list_individual_assignments` and
  `list_individual_pledges`; their indexed replacements and every filter/path
  change are listed in the [0.35 migration guide](../documentation/provider-migration-0.35.md#church-community-builder).
  Preserve write approval and read-only scope boundaries. Require canonical API
  paths and documented JSON bodies, withhold private file/payment/calendar
  links and OAuth credentials permanently, and classify unproven HTTP 409 meanings
  as `connector_call_failed`. Legacy v1 XML remains outside the provider.
- Run browser and dependency-audit jobs for relevant pull requests and every main/nightly run. Visual comparisons do not retry; failed attempts upload the Playwright report with diffs and traces. Weekly provider drift scans remain advisory and separate changed contracts from standing manual reviews.
- Select conditional browser, audit and Eve jobs with one inline changed-files step; missing or invalid selection outputs fail the required check gate.
- **Breaking:** Standardize Cloudflare's nine existing tools. Rename hatch `select` to `fields`;
  hatch reads/writes/uploads retain the safe vendor envelope (`data.id` →
  `data.result.id`, arrays under `data.result`; select `result.id`/`result[].id`).
  `cloudflare_api_upload` data likewise becomes the envelope: `data.id` → `data.result.id`.
  Named reads keep projected shapes and gain `fields`; account/zone lists replace
  `perPage`/`page` with `limit`/opaque `cursor`, and `accounts`/`zones` with `items`.
  Replace hatch `page.next` and raw continuation values with signed
  `page.nextCursor` at `page.param`/`page.in` where the pin establishes an
  unambiguous adapter; other envelopes retain their vendor query protocol. Operation search defaults to six hits
  and caps at eight, with bounded search/details continuation. Numeric paging
  constraints fail before I/O; HTTP 409 becomes generic `connector_call_failed`.
  No tool names or approval classifications change. Pins, configured path defaults,
  R2 headers, uploads, text/NDJSON framing and in-band refusal semantics remain.
- Record decision 0012: hosted MCP servers are generic `remoteMcp()` configuration, discovered at runtime and classified from their annotations, with no vendored MCP providers, catalogs, classification maps, hosted drift or per-tool guides. Amend decision 0011 to govern only vendored APIs, and add C.0a–C.0d to decision 0009's Phase C. Nothing a deployment or agent sees changes yet.
- Record decision 0014: standardize vendored API step-2 tool shapes on an indexed coverage hatch, evidence-backed curated tools and optional generated per-operation catalogs, with discovery budgets.
- Pin `effect` to exactly 4.0.5 (from `^4.0.0`). A deployment that also depends on Effect, such as an Alchemy resource stack, must pin the same 4.0.5 to resolve one copy. Bundle caps stay on the deployed shapes; per-provider entries are now reported against their baseline instead of capped, because every deployment already pays for the Effect core through the root. `ProviderDefinition`'s `bundle.maxGzip` stays accepted but deprecated and ignored.
- Record the Effect-native rewrite and Clerk organization mode as decision 0009.
- Record decision 0010's provider kit design and implement request-ledger integration, fixed write capacity, atomic step/item reservation and call-owned cancellation. Every maintained provider now uses the kit; writes preserve the core's whole-call outcome and structured recovery rules.
- Preserve recorded HTTP status in operator failure records for bare write-401 fallbacks, Google writes with unknown outcomes, and oversized responses. Agent error codes, messages, retryability, and write outcomes stay unchanged.
- **Breaking:** Standardize GitHub's agent surface for 0.35: add `github_api_search`,
  `github_api_details`, `github_api_read` and destructive `github_api_write`
  over an immutable operation pin with a reviewed repository-read and release-write
  allowlist. Replace `create_release` with POST `/repos/{owner}/{repo}/releases`,
  `update_release` with PATCH `/repos/{owner}/{repo}/releases/{release_id}`, and
  `delete_release` with DELETE on that release path through `github_api_write`.
  Move repository and release identifiers into the path and write values into body.
  Release creation now uses the destructive hatch; the host may request confirmation.

  Keep `list_scopes`, `search_scoped` and guarded `merge_pull_request`. Replace
  named `page`/`pages` with signed `cursor`, `per_page` with `limit`, and legacy
  scope/repository/partition results with `{items,page}`; search rows carry
  `scope`, `repository` and `item`. Search visits one partition page per call,
  retains `incomplete_results`, and omits inexact aggregate totals. The default
  scope-list size changes from 100 to 30; both named lists cap limit at 100.
  Named continuations bind the original effective limit. Omission uses 30 and is
  accepted for a cursor issued with limit 30; mismatches name the expected limit.

  Add `fields` to named reads and both call hatches; hatch continuation uses a
  separate signed cursor. Release hatch replies use `{status,data}`, including
  `data:null` on an empty delete. Reject noncanonical target/file paths before
  credentials. Preserve permanent secret withholding and refuse raw search/merge,
  secret/admin, archive/log downloads and raw diff media routes. Inline UTF-8 file
  content and patches are redacted before 32,768-character cuts reported through
  `truncated`. A failed auxiliary merge lookup claims no unknown write outcome;
  `merged:false` is an in-band failure. Kit fallback errors classify 400/422 as
  invalid arguments, retain documented rate-limit facts, and distinguish failed
  body reads from malformed JSON. See the GitHub migration section for exact paths,
  field selections, paging and authentication setup.

  Support canonical nested contents paths and the repository root listing. Encode
  branch-name slashes as `%2F` in commit and compare paths; unmatched raw-slash
  refs include this repair hint. Refuse owner-prefixed object refs and
  cross-repository comparisons before authentication. PR-list head filters require
  `login:branch`; bare branches are refused because GitHub silently ignores them. Withhold
  configured App private keys when echoed in repository data.
- Run provider characterization goldens in forward/reverse order on Node and canonical order on workerd. Normal runs capture once; nightly Node checks add identical repeats, jitter seeds and the full source-probe matrix. Reuse fixed public RSA fixture keys without caching evaluated module graphs or changing golden bytes.
- **Breaking:** Standardize Google Docs with four indexed `docs_api_*` hatches over all three pinned API methods, retaining all six named tools. Additive create, append and insert retain their explicit `destructiveHint:false` annotation and remain writes. Hatch batch writes require a revision, 1–100 requests and exactly one supported GA kind each; preview comment and suggestion kinds remain refused. Generic create sets only a title; the named create retains separate create/initial-text steps and partial-create recovery.

  Remove `get_document.raw`; use `docs_api_read` with `/documents/{id}` and `query.includeTabsContent:true`, reading the vendor document from the hatch value's `data`. Add `get_document.fields`. Replace unsigned `e:` cursors with signed content/revision-bound cursors; start without a cursor and keep read arguments fixed. Terminal pages omit `nextCursor` instead of returning null. Replace `tabs[].textTruncated` and `repliesTruncated` with top-level `truncated` paths; remove `replyCount` and use `replies.length`. Ambiguous document 404s report `connector_call_failed`, while standard read 5xx failures report `unavailable`. Temporary image `contentUri` access capabilities are permanently withheld; ordinary authored links remain. See the Google Docs section in the 0.35 provider migration guide for concrete calls.
- **Breaking:** Standardize Google Drive's agent surface while retaining its 17 named tools and adding four indexed `drive_api_*` tools. Named lists return `items` instead of `files`, `permissions` or `drives`; terminal cursors are omitted, old cursors must be discarded, and all named reads accept narrowing `fields`. Replace `truncatedFields` and `contentTruncated` with `truncated` paths. The hatch executes 13 reviewed JSON metadata operations from a pinned 64-method inventory; all grants remain in `share_file`, and media, ownership transfer, permanent deletion, watches and credential minting stay refused. Use standard error/outcome mapping, treat move lookups as auxiliary, refuse altered decision metadata before follow-up dispatch, and permanently withhold private access keys and download destinations. Dispatched write timeouts now use `write_outcome_unknown` instead of `connector_call_failed`, with `uncertainCall` evidence. `create_folder` and `restore_file` retain their explicit `destructiveHint:false` catalog annotation and remain writes. Named-list `fields` and `maxBytes` may change between pages without invalidating a cursor. Existing names are unchanged; Drive had no raw argument to remove. See the Drive section of the 0.35 provider migration guide for request and result examples.
- **Breaking:** Standardize Google Forms with four indexed `forms_api_*` hatches while keeping
  all six named tools. Replace `get_form.raw` with `forms_api_read` at
  `/forms/{formId}` and read the vendor Form from `data`. `list_responses.responses`
  becomes `items`, and its redundant `formId` is removed. Named reads accept
  `fields` (per item for response lists); terminal pages omit `nextCursor`.
  Discard old cursors after upgrade. Size cuts use `truncated` paths instead of
  batch booleans or `moreOptions`/`moreQuestions`; recovery question ids remain.
  Temporary image access destinations are permanently withheld. Publish settings
  and all watches stay refused. Named-write classifications and scopes stay the
  same; the new write hatch is destructive. See the Google Forms section of the
  0.35 migration guide for concrete path, body, cursor and result mappings.
- **Breaking:** Standardize Gmail's read surface with three indexed hatches and retain all nine named tools. Gmail is the documented decision 0014 exception: no `gmail_api_write`; only `create_draft`/`update_draft` write drafts, and sending is never available. Replace `get_message.raw` with `gmail_api_read` (`path: "/messages/{id}"`, `query: { format: "full" }`, resource in `data`). Named list `threads`/`drafts`/`labels` become `items`; remove the named search estimate. Named reads gain `fields` and preserve thread continuations; labels use one bounded unpaged read, size booleans/omission counts become top-level `truncated` paths, terminal cursors are omitted and old private cursors expire. Use top-level `cursor` for signed hatch continuation instead of raw `query.pageToken`. Copied threading headers now refuse malformed/control/non-ASCII tokens before saving. Standard error meanings replace legacy wording. Draft approval classification, MIME/attachment safeguards and scopes remain unchanged. See the Gmail section of `documentation/provider-migration-0.35.md` for every mapping.
- **Breaking:** Standardize Google Sheets with four indexed API hatches and all nine named
  workflows retained. Replace `get_spreadsheet.raw` with `sheets_api_read` full
  vendor JSON; add result `fields` to named reads. Terminal cursors are absent.
  Replace named-range omission counts, value-cell/per-range cut flags and batch
  reply summary/omission counts with standard `truncated` paths. Keep cell content
  as requested data, scalar/null value semantics, whole-row paging and named
  append's INSERT_ROWS pin. Explicitly admit seven reads (including three read
  POSTs) and ten writes, with bounded values and batches; refuse preview comment
  and external data-source batch mutations. Use standard kit errors and preserve
  ambiguous unknown-id and once-only write outcomes. See the 0.35 provider
  migration guide for argument, envelope and path mappings.

  Sign named cell-content continuations and bind them to the admitted delegated
  caller for mapped subjects; restart existing unsigned `get_values` cursors after upgrading. Preserve
  `truncated` on every named read after field selection and preserve value-read
  continuation metadata. Keep operation action words and conditional refusal
  reasons in the first summary sentence used by discovery.
- **Breaking:** Standardize Google Slides with four indexed `slides_api_*` hatches while keeping all 15 named tools. Generic thumbnails remain refused; `get_slide_thumbnail` keeps its private temporary-link workflow. Batch writes retain the 49 reviewed request kinds, revision preconditions and separate comment-save outcomes. Remove `raw` from `get_presentation`, `get_page` and `list_comments`; use `slides_api_read` for structural JSON. Rename list `layouts`/`threads` to `items`, move exact `total` into `page.total`, omit terminal `page.nextCursor`, and restart old content cursors once for signed continuation. Replace boolean `truncated`, reply `cut`, `elementsNotShown`, `layoutsNotShown`, `repliesNotShown` and `revisionIdNotShown` size reports with `truncated` paths. Rename projected `get_presentation.pageSize` to `canvasSize` (slide dimensions); full hatch JSON keeps vendor `data.pageSize`. Named reads gain narrowing `fields` that retain `page` and `truncated` metadata; hatch responses use `{status,data}`. Presentations.get details retain the legacy `presentationsId` parameter spelling. The new write hatch is destructive; the additive named tools `create_presentation`, `create_slide`, `create_comment` and `create_comment_reply` retain their explicit `destructiveHint:false` catalog annotation and remain writes. Replacement hatch reads redact temporary Image, SheetsChart and StretchedPictureFill `contentUrl` links to `"[redacted]"`, keeping `sourceUrl` and the named thumbnail workflow. Hatch comment-save state and advice remain in envelope-level `warnings` after `fields` selection, without fabricating vendor data. See the Google Slides section of `documentation/provider-migration-0.35.md` for concrete path, query and body mappings.
- Across maintained API providers, kit writes now refuse whole withheld scalar values and withheld links before running, including named Gmail, document, sheet, and other write tools. Longer prose may mention `[redacted]`; paths and queries refuse any containment. Authenticate bound cursors with a persistent deployment key, connection/personal-owner binding and index content hash; pre-upgrade cursors stop working and require a fresh first page. Report key-storage failures as retryable `unavailable`, and reject unknown declared error codes at construction.
- Rewrite the product overview and add explanatory guides for connections, agent access, and safety.
- **Breaking:** Require Node deployments to serve with `listen()` from `@zackbart/connecta/node` and install `undici@6.29.1`. Without its owned sender, every maintained-provider write, every reviewed POST read and every remote MCP write is refused before sending, although each worked in 0.34.1. With `listen()`, every maintained-provider request, reads included, remote MCP writes and downstream OAuth credential POSTs use the owned sender. It connects directly by default or through an explicit HTTP(S) CONNECT `proxy` option, ignoring `NODE_USE_ENV_PROXY`, `HTTP_PROXY`, `HTTPS_PROXY` and host proxy dispatchers. Remote MCP reads and OAuth discovery GETs retain native fetch and need their own host proxy policy.
- **Breaking:** Standardize Overflow's agent surface for 0.35.0. `overflow_api_get` becomes `overflow_api_read`, `overflow_api_mutate` becomes destructive `overflow_api_write`, and new `overflow_api_search`/`overflow_api_details` discover the 38 reviewed operations. `list_tap_events`, `list_webhooks` and `list_webhook_event_logs` move to indexed reads of `/tap/events`, `/webhooks` and `/webhooks/{webhookId}/event-logs`; flattened rows become vendor records under hatch `data.data`. Hatch query pairs become an object, with repeated arrays under bracketed names; `{ result }` becomes `{ status, data, page? }`. Paths remain relative to `/api/v3`, unindexed calls retire, and subscription creation uses `/subscriptions/{donorId}` rather than undocumented `/subscriptions` plus a body `donorId`. Remove `raw` from all named reads. Named `page` becomes opaque `cursor`, list noun keys become `items`, numbered `page`/`limit`/`totalCount` metadata becomes `hasMore`/optional `nextCursor`/vendor-stated `total`, payment methods gain paging, and delivery tokens move into hatch `page.nextCursor` with the vendor parameter named explicitly. All named reads and both call hatches gain narrowing `fields`. Preserve text `/health`, JSON-string or plain-text refund acknowledgements and empty write acknowledgements; refuse other unexpected non-JSON successes. Permanently strip webhook keys matching `secret|signing|hmac` case-insensitively, including nested delivery payloads. HTTP 422 becomes `invalid_args`; 409 stays generic. The sensitive set remains empty, writes still need host approval and have no idempotency key, and the maintained provider setup and 0.35 migration describe the exact replacements.
- **Breaking:** Standardize Planning Center's agent surface for 0.35.0 (#703). `pco_api_get` becomes `pco_api_read`, `pco_api_mutate` becomes the destructive `pco_api_write`, and new `pco_api_search`/`pco_api_details` discover the ten pinned products' operations. Hatch query pairs become an object, `{ result }` becomes `{ status, data, page? }`, arbitrary unindexed paths and per-call `version` are removed, and `fields` narrows declared results. Every named `raw` is removed; named-list `perPage`/`offset` become `limit`/opaque `cursor`, noun keys become `items`, `page.nextOffset` becomes `nextCursor`, terminal cursors are omitted, and named `totalCount` is replaced by optional reliable `page.total` (paged hatch reads also expose `page.total`). `get_plan.plan` moves to the top level; `itemsTruncated`/`teamMembersTruncated` become `truncated` paths. Acknowledged workflow-card actions return `{ ok: true }`. People's documented duplicate 409 now means `conflict`; incomplete body reads and malformed JSON have distinct messages. The source's empty-path verification artifact is omitted from the index. Publishing's signed-download generation and Webhooks signing-key rotation are refused before transport. Hatch per_page preserves and validates the vendor's integer range 1–100. Private calendar codes, private file destinations and opaque webhook payload/body/header values stay withheld alongside permanent credentials, without a widening argument or option.

  Removed wrappers move to the indexed method/path: `add_person_email` → POST `/people/v2/people/{personId}/emails`; `add_person_phone_number` → POST `/people/v2/people/{personId}/phone_numbers`; `list_lists` → GET `/people/v2/lists`; `list_list_people` → GET `/people/v2/lists/{listId}/people`; `run_list` → POST `/people/v2/lists/{listId}/run`; `add_workflow_card_note` → POST `/people/v2/people/{personId}/workflow_cards/{cardId}/notes`; `list_forms` → GET `/people/v2/forms`; `list_form_submissions` → GET `/people/v2/forms/{formId}/form_submissions`; `add_plan_item` → POST `/services/v2/service_types/{serviceTypeId}/plans/{planId}/items`; `list_songs` → GET `/services/v2/songs`; `list_song_arrangements` → GET `/services/v2/songs/{songId}/arrangements`; `list_group_events` → GET `/groups/v2/events` or `/groups/v2/groups/{groupId}/events`; `list_check_in_events` → GET `/check-ins/v2/events`; `list_check_in_event_periods` → GET `/check-ins/v2/events/{eventId}/event_periods`; `list_check_ins` → GET `/check-ins/v2/check_ins` or `/check-ins/v2/events/{eventId}/check_ins`; `list_calendar_event_instances` → GET `/calendar/v2/event_instances`; `list_signups` → GET `/registrations/v2/signups`; `list_signup_attendees` → GET `/registrations/v2/signups/{signupId}/attendees`; `list_batches` → GET `/giving/v2/batches`; `list_pledge_campaigns` → GET `/giving/v2/pledge_campaigns`; `list_pledges` → GET `/giving/v2/pledge_campaigns/{pledgeCampaignId}/pledges`; `list_recurring_donations` → GET `/giving/v2/recurring_donations`; `list_webhook_subscriptions` → GET `/webhooks/v2/webhook_subscriptions`. Their old id arguments fill path slots; paged-read `perPage` becomes query `per_page` and continuation uses signed query `offset`, while attribute/filter/include argument mappings are listed completely in the Planning Center section of `documentation/provider-migration-0.35.md`. Additive writes moved to the hatch now require approval for a destructive tool. Operator setup moves to `documentation/providers.md` and agent conventions are generated.

  Removed additive writes now accept empty 2xx replies as success and return the vendor envelope. Custom-field writes use POST `/people/v2/people/{person_id}/field_data` or PATCH `/people/v2/field_data/{field_datum_id}`. Reviewed provider-local discovery summaries cover volunteer rosters, church group leaders, custom fields, order of service and People profile roots.
- Record the provider standard as decision 0011, and enforce it for contributors. The standard covers one folder layout per kind, fixed evidence names, `drift.json` version 2, `SKILL.md` limited to agent guidance, and one agent-facing shape for hatches, paging, results, errors, `fields` and privacy, with `composed` folded into `dual`. A new provider folder must meet it. The 23 existing providers are listed as pending, and each leaves the list in two migration PRs. Nothing a deployment or agent sees changes yet.

  Keep all three characterization goldens byte-identical in step 1 after safety back-ports, and require fresh affected evals for every step-2 PR. Guard pending exemptions against additions and reinsertions using the pre-push commit in main CI, the PR base in PR CI, and the merge base locally (with a first-parent fallback when the base equals HEAD); missing history fails closed. Require offline authored-tool fixtures independently of convention metadata, and validate standard schema types, required fields and hatch envelopes on both runtimes. Preserve observation-only hosted catalog names and annotations separately from served classification.
- Reduce required PR CI to static/build, complete Node coverage with INV/spec enforcement, selected native workerd boundaries, and a fail-closed `check` gate. Browser and dependency audit block relevant PRs through one inline changed-files step with NUL-delimited paths; main and nightly always run both. Compare forward/reverse golden bytes on Node and canonical bytes on workerd, with repeats and jitter nightly. Run package/Docker smoke on main and nightly and advisory provider drift weekly. Remove custom selection machinery, retain a small no-new-provider-exemptions check, and keep additional release checks in `release:check`.
- Remove low-value tests from the inbound auth, admission, Clerk, downstream OAuth, remote MCP, storage, operator store, and server suites: duplicates, implementation-detail and wording pins, and cosmetic matrices. The strongest guards for each security property, every spec coverage reference, and the shared storage contract that runs against both drivers stay. Runtime behavior is unchanged.
- Prune redundant operator UI checks and the browser state/viewport matrix, retaining real operator flows, browser security checks, and four representative visual baselines.
- Prune redundant core tests and repeated executor matrices while retaining security, guest contract, and package surface coverage.
- Prune provider tests duplicated by characterization goldens, shared safety checks, and broader contract suites, and remove obsolete provider contract fixtures.
- Remove redundant core test matrices and narrow D1 proxy checks while retaining wire, security, and native runtime contracts.
- Prune redundant core test cases and reduce QuickJS log-limit fixture costs while retaining sandbox limits, request cleanup, privacy, and wire-contract coverage.
- Prune redundant provider tests while retaining characterization goldens, provider-standard evidence, value-safety reviews, and provider-specific security regressions.
- Release core and the Eve helper together at 0.35.0, finalize upgrade guidance and release status, and document the Eve app's required undici override. Extend the generated-container smoke to verify non-root SQLite token adoption, rotation and restart, credential-free loopback health, active QuickJS shutdown, and physical remote MCP write attempts through the installed transport.
- **Breaking:** Send remote MCP writes through the owned Node transport so HTTP 421 responses
  and host retry dispatchers cannot silently repeat them. Node deployments must
  serve with `listen` from `@zackbart/connecta/node` to send remote writes. Node
  hosts serving `connecta.fetch` without `listen` lose remote writes that worked
  in 0.34; those writes are now refused before dispatch. The owned transport
  connects directly by default or through an explicit HTTP(S) CONNECT proxy,
  ignoring ambient outbound proxy settings and host dispatchers.
  Unconfirmed dispatched writes retain an unknown, non-retryable outcome.
- Documentation now names 0.35.0 as the consolidated rework release. The GitHub personal-auth refusal no longer promises per-user OAuth attribution in a specific release.
- Run QuickJS executor coverage in parallel across execution, limits, and lifecycle suites, reusing warm children for ordinary result and host-error cases while retaining fresh executors for interruption and shutdown coverage.
- Pin SQL batch rollback with failure-injection tests for SQLite and real local D1, including multi-key copies and expiry sweeps.
- **Breaking:** Standardize Stripe's six-tool API surface for 0.35. Tool names stay the same.
  Replace `select` with `fields` on `stripe_api_read` and `stripe_api_write`;
  both named reads also accept `fields`. Invalid roots fail before dispatch.
  Replace `page.next` with `page.nextCursor` and pass it as the top-level
  `cursor`, retaining the original path, filters and selected fields. Raw
  `query.starting_after`/`query.ending_before` record-id anchors remain supported
  on a first request without cursor; a cursor with a raw anchor or both directions
  is refused. Raw vendor continuation tokens cannot be used as cursor. Search
  defaults to 6 hits and caps at 8 instead of 10/50; it and large details results
  have explicit continuation, bounded discovery and `truncated` paths. Search
  drops `tag`, omits `tool` for refused operations, and adds `named`/`matched`.
  HTTP 409 now fails as `conflict`; oversized 424 replies preserve dependency
  failure and unknown-write semantics, and failed body reads receive truthful
  wording. Writes refuse whole withheld placeholders and links before dispatch.
  The guide uses generated conventions. See the Stripe section of
  `documentation/provider-migration-0.35.md` for the complete mapping.
  The guide identifies the configured account and its confirmation read. V2
  pages retain fetched data without a continuation when the next URL adds
  omitted parameters; a signed cursor in a raw record anchor is refused with
  guidance to use `cursor`.
- **Breaking:** Standardize Tithe.ly's agent surface for 0.35.0 (decision 0011 step 2). `tithely_api_get` becomes `tithely_api_read` and `tithely_api_mutate` becomes `tithely_api_write`: `query` and `form` name/value lists become `query` and `body` objects, the reply `{ result }` becomes `{ status, data }`, and each call is checked against Tithe.ly's documented operations before it is sent. New `tithely_api_search` and `tithely_api_details` find operations and their parameters without reading account data. `get_organization` and `get_account` are removed: use `list_organizations`/`list_accounts` rows or `tithely_api_read`. `raw` is removed from every named read, and `sensitiveFields: "return"` now widens only the hatch. Lists return `{ items, page }` (the `organizations`, `accounts`, `charges`, `recurringCharges` and `paymentMethods` keys are gone), `page.nextCursor` is omitted on the last page, `list_payment_methods` pages with `limit` and `cursor`, every named read takes `fields`, and organization rows now include `widgetId`. 429 and 5xx answers use the kit's standard wording. The guide's paging, hatch, write and error conventions are generated, and operator setup moves to the maintained provider setup page.
- **Breaking:** Standardize Vercel's API tools for 0.35.0. Replace `delete_project_env_var`
  with `vercel_api_write` using DELETE `/v9/projects/{projectId}/env/{envVarId}`;
  both are destructive and use the host's write route. Other tool names remain.
  Replace hatch `select` with `fields`, `list_teams.until` with `cursor`, and runtime
  log `maxRows` with `limit`. Named lists return `items` and `page`; `defaultTeamId`
  is connection context. Hatch `page.next` becomes signed `page.nextCursor`, passed
  unchanged in `query[page.param]` (`page.in` is `query`). Search defaults to six
  hits, allows eight, and pages within 16 KiB; details page within 32 KiB.

  Named reads accept narrowing `fields`. Log truncation uses dot-path arrays,
  replacing boolean `truncated` and row `textTruncated`; runtime `stopped` remains
  the collection reason. Unexpected HTML/text/binary acknowledgements for JSON-only
  operations now fail; dispatched writes report an unknown outcome without replay.
  Undocumented upload text acknowledgements (`data.contentType`/`data.bytes`) retire.
  HTTP 409 uses generic `connector_call_failed`, absent a reviewed conflict meaning.

  The Vercel pin is updated to reviewed bytes `4a06e85c2848`: four nondeprecated
  operations added, no removals, eight changed request contracts. API-key quota
  responses withhold the entire API-key subtree. Configured `teamId` remains a
  routing default with intentional teamId/slug/null overrides, enforced consistently
  across named tools, hatches and uploads; token permissions remain the access boundary.

  Raw environment upserts with only `failed[]` now raise `invalid_args` instead of
  returning successful hatch data; upsert/update-by-id guidance remains. Partial
  hatch batches retain both `created` and `failed`. Partial named upserts report
  created ids and failed variables; missing acknowledgements report unknown outcome
  without replay. Documented billing JSONL, sandbox command NDJSON and log stream
  media still parse into rows. Artifact downloads are explicitly refused because
  they serve binary bytes despite the JSON contract. Audit-event `drainUrl` is
  withheld entirely, including secret path components and query tokens. URL-shaped
  continuations retain page data while refusing continuation.
- A write the downstream answered with HTTP 401 now has an unknown outcome by default in maintained providers and `api()` connectors, since a server may act on a request before it rejects the credential. It keeps its `auth_required` (or `downstream_oauth_required`) code, `reconciliationRequired: true`, and the `authorize_connector` handoff, whose instructions say to authorize and then re-read the target before any fresh call; it gains `writeOutcome: "unknown"`, a message saying the write was sent before the vendor rejected its credential, and no retry advice, key-reuse advice or wait. That holds whatever the call met after the 401 (a body past the response ceiling, a later failure in the same call, a 401 on a composite write's later request, a custom `api()` handler, a 401 answered inside another `api()` or `remoteMcp()` connector the call reached, directly, through a custom connector or from a program, or the call's deadline or the caller's cancellation, which no longer report `write_outcome_unknown` with key-reuse advice) and whatever idempotency key the write carried. Such a call never succeeds: a handler that caught the 401 and returned, or a result that could not be processed, still ends in that verdict, and programs count the write in `writes.unknown`. Before this, Breeze, Cloudflare, GitHub, Mixpanel, Notion, Overflow, Planning Center, Tithe.ly and Vercel reported such a write as a known refusal. A provider keeps that refusal only with reviewed vendor documentation that the vendor authenticates a request before acting on it: Stripe's API-key connector does, for an API v1 answer carrying Stripe's `Request-Id`, since Stripe documents an invalid API key as an error that occurs before execution begins, so its write 401s are unchanged. A write whose credential renewal fails after a 401, for any reason, keeps the 401's authorization code and handoff with an unknown outcome; before, a renewal that failed without an authorization verdict (an operator disconnect racing an `api()` OAuth refresh, an Infisical login outage, a direct `remoteMcp()` write whose caller left during the refresh) became `connector_call_failed`. A renewal that succeeds still leaves a non-retryable `connector_call_failed` with an unknown outcome, even if the handler catches the failure and returns, and no write is ever sent again after a 401. A renewal succeeds only when it yields a different credential than the one the write sent: a refresh or login that hands back the rejected token (remote MCP's OAuth refresh included), or an Infisical recovery already spent earlier in the same request, renews nothing, and the write keeps its handoff. A call whose renewed write shares it with another write stays unknown, never retryable, with no wait or key-reuse advice. A direct guarded transport settles successful mapper returns too. A caught read 401 (positive operation/tool classification plus a recorded GET or HEAD is required; method-override headers always count as writes), or a declared refusal followed by a successful write, does not block success. Reads answered 401 are unchanged.

  A guarded transport that delegates through `ctx.fetch` or `ctx.oauth.fetch` keeps a separate record of each physical send, so a later response cannot erase an earlier write 401 or lend it the wrapper's read evidence. Dispatch and method fields are locked once sent, each response status is recorded once, and renewal only adds that request's own mark. Read replays through static OAuth and remote MCP also keep separate records. The built-in OAuth transport can hand its unsent entry to the recording grant once; every further send gets a new entry, and a response names only its own record. Custom delegated entries do not inherit the wrapper's declared refusal or explicit read classification; this can conservatively leave a successful composite unknown, including when the request init is copied.
- Compose registry, catalog, invocation, and maintained API calls through native Effect programs while preserving the Promise API, request revocation, secret redaction, and write outcome contracts.
  Preserve delegating registry wrappers, recoverable native validation failures, graceful stash refusal on corrupt storage, and cleanup error structure. Release completed catalog-read finalizers from long-lived request scopes.
- Dispatch HTTP routes through two public Effect HttpRouters built once per handler, preserving raw paths, route ordering, method refusals and response-body lifetimes.
- Compose inbound authentication and downstream OAuth as native Effect programs while preserving Promise adapters, credential ownership, one-use grants and cancellation behavior.
- Compose upward MCP registration, tool and Skills dispatch, continuation policy, and result redaction with native Effect programs while preserving the modern and fresh stateless legacy SDK protocol adapters and Promise APIs.
- Compose SQLite and D1 storage, activity history, and KV copy operations with native Effect SQL execution while preserving Promise APIs, atomic claims and batches, existing database formats, and payload-free diagnostics.

  Native storage and activity validation and decoding failures retain the original thrown value in the typed failure channel, matching custom Promise adapters.
- Finalize the joint Connecta and Eve 0.35.0 release notes with the completed Effect core, explicit Node proxy support, credential transport requirements and authenticated request-body limits.
- **Breaking:** Bound authenticated MCP request bodies with `admission.requests.maxBodyBytes`, defaulting to 4 MiB on every endpoint. Oversized streams stop with the existing 413 refusal and release admission. The Node adapter's separate pre-auth buffer drops from 10 MiB to 4 MiB.
- Run Worker Loader and QuickJS host acquisition, execution, cancellation, and cleanup as native Effect programs while preserving the Promise executor contract and synchronous lease release.
- Compose remote MCP connection, catalog, call, resource, Skills and auth workflows as native Effect programs around the pinned SDK, preserving Promise APIs, request lifetimes, complete caches and one-attempt writes. Honor decorated or replaced storage and activity methods through native dispatch, including nested storage namespaces.
- Preserve original API-operation summaries and expose reviewed policy in a separate `refusal` field. Search retains bounded actionable reasons; details returns complete reasons, including methods intentionally absent from call schemas. Gmail remains draft-only with no write hatch (#1033).
- Reduce generated provider index storage by sharing complete parameter rows and decoding operation details lazily, preserving schemas, refusals, search results and cursor identity.

### Fixed

- Maintain defensive redaction boundaries while preserving ordinary text and link spelling.
- Settle write failures from the complete logical call's dispatch ledger (H1). Only positive pre-dispatch or served-refusal evidence can establish a known failure. A dispatched write with an uncertain result is non-retryable, including when later calls fail, guest code catches an error or a recovery wrapper supplies authorization guidance. Programs retain `writes.unknown` and require reconciliation before a fresh write. Direct keyed Stripe requests retain only the retry guidance supported by the vendor's actual idempotency contract. See [write outcomes and recovery](https://github.com/zackbart/connecta/blob/main/documentation/code-mode.md#writes).
- Bound result-paging authentication to once per access-validation pass and reuse connector catalogs within each pass, so large search handles page within their deadline even with slow token storage. Keep both live access checks, including revocation during paging, and distinguish access-validation timeouts from result-storage timeouts.
- Make CI Chromium setup resilient to slow Ubuntu mirrors with cached browser downloads, HTTPS package sources, bounded apt operations and one install retry.
- `clerkAuth`'s extra Backend API verification of an opaque OAuth access token works on Workers. It asked for `redirect: "error"`, which workerd rejects, so every opaque token was refused there; it now asks for `manual` and refuses a redirect without following it. The verification also ends its request and response body on every outcome, including an error status, an oversized body, a caller that leaves, and the ten-second deadline. It previously left the request open and the body unread after an error status, and read a body of any size; the response is now read as bytes and refused past 64 KiB.
- Infer write outcomes and reconciliation advice from call-owned dispatches. A failed maintained-provider call whose complete tracking records an auxiliary resource read and no call-owned dispatch keeps its retry or authorization recovery advice, including when it reports a timeout. Explicit unknown-outcome markers always take precedence. Empty ledgers, missing or incomplete evidence, authentication POSTs alone, kit requests falsely declared as auxiliary reads, custom `api()` and `remoteMcp()` connectors, invocation deadlines, cancellation, and dispatched call-owned writes remain conservative. Auxiliary effect labels do not change core write reservation or replay rules.
- Stabilize the shared-deadline tests for direct and guest calls: they now expire each short deadline only after the downstream call has started, so catalog resolution or hashing on a slow host can no longer end the call in the `catalog` stage before the stage under test.
- Make the OAuth Restart expiry-ambiguity test wait for refresh receipt explicitly, preserving delayed storage and late-response assertions without a wall-clock polling deadline.
- Clarify that hosts own write confirmation, retain connector identity guidance alongside bounded API-search pointers without duplicate filter-recovery text, and suppress write pointers on read-only endpoints. Unreadable successful write responses report an unknown outcome and say to check before repeating; auxiliary read failures keep their read wording. Configured credentials return conditional guidance with their operator handoff, including after an authentication failure in an earlier request.
- Clarify that Node deployments need `listen()` and the template's `undici` dependency for guarded provider writes and requests using non-GET/HEAD methods, including reviewed read-only POSTs. Correct the Vercel value-safety source reference. Record the already-shipped shared provider-kit behavior that attaches a bounded `httpStatus` fact to operator failure records, including GitHub failures.
- Preserve reviewed vendor failure classifications when private request values overlap public error reasons or codes, while keeping diagnostic text redacted.
- Preserve failure classification and bounded retry delays when sent private values match declared numeric response headers or body fields. Delays are read as whole seconds or an HTTP-date and capped at 24 hours; off-spec values such as `"1.5"` no longer give a retry hint. Failure messages and operator records continue to use redacted data.
- Keep golden captures bounded while allowing delayed native Web Crypto to settle before resuming the driver. Producer-fed reads retain bounded rejection and full capture cleanup, preserving existing golden observations and allowing the next capture to run after unsupported producer dependencies. Reject late work from closed capture epochs so exhausted native cleanup cannot contaminate later observations.
- Regenerate Planning Center drift output after the hosted-half removal dropped `generated.hosted`.
- Make activity-label deadline tests wait for resolver entry and check URL scanner work with deterministic character/search-work budgets and a generous time backstop for native regex scans.
- Grade Google eval tasks from returned resource facts and final state across equivalent reads. Tighten shared Google index, field-mask, and Discovery evidence guards before product migrations. Accept referenced Discovery evidence and projected named-read page schemas in the provider-standard checker.
- Stabilize the executor-shared write-deadline and Infisical recovery tests: they now expire each short deadline only after the write has been dispatched, so catalog resolution or the login exchange on a slow host can no longer end the call before the stage under test. The Workers test project now reports only rejections still unhandled after the microtask checkpoint, as Node does, so a cancelled response body or a deadline that ends a catalog listing no longer reports a spurious unhandled rejection.
- Improve API operation discovery for noun phrases, create and update phrases after conversational framing, cell references, and explicit refusals with the same reviewed reason in search, details, and calls. Generated provider guidance names tools that can continue, explains the cursor location, preserves continuation before a program exceeds its call limit, and summarizes nonzero refused operations with a count and details lookup.
- Rank API operations by intent and the requested action before root-collection ties. Keep explicit write verbs when their objects contain read words, accept modifiers before resources with bounded noun coverage, recognize common plurals and conversational queries without admitting verb-only matches for an unrelated resource, and keep Planning Center person operations reachable beyond the leading profile results.
- Preserve vendor error wording when a read answered HTTP 421 becomes retryable, and withhold provider hook defect text during credential probes.
- Withhold vendor text from provider-kit result-hook defects, require canonical path resolution for reviewed tables even with a global review, and preserve accepted-write retry diagnostics with the original HTTP status.
- Replace the former narrow-matrix retry policy with four representative light/dark Overview and connector Connection baselines. Visual comparisons never retry; failed attempts retain diffs and traces.
- Close accepted Node connections that have not sent their first HTTP request during graceful shutdown. Spare client sockets left after canceled authentication probes no longer hold token adoption, rotation, and doctor deployments open until the shutdown deadline; active requests and sandbox children still receive cleanup.
- Stabilize the operator-sink output tests: their sentinel check now matches only planted markers, so a random activity id whose hex digits happen to contain the marker suffix no longer fails the run.
- **Breaking:** Constrain Stripe and Cloudflare non-JSON success responses to reviewed operation/media pairs, preserving downloads, streams, raw Worker content and R2/KV object reads. Unexpected HTML/text on JSON writes reports an unknown outcome without replay. Withhold Vercel partial environment-write failure prose, identify the sent key, and retain safe created ids/keys and failed keys/codes after redaction. Validate pinned path parameter types, enums and numeric bounds before dispatch, including canonical ASCII decimal safe-integer ids.

  Overflow refund initiation accepts the documented application/json string, the narrow NestJS-compatible text/plain acknowledgement, or an empty 2xx acknowledgement. Nonempty HTML, binary, other media and JSON-object replies produce an unknown write outcome; check the target before repeating the single dispatched write. Vercel env value inputs are marked writeOnly and echoes are withheld on named and raw env writes.
- Stabilize the bounded skill-cancellation test: it now expires its deadlines only after the downstream skills scope opens, and a new test covers cancellation that lands while local skill manifests are still being hashed, before any downstream scope opens.
- Consolidate generated provider drift key and digest validation in the shared drift validator. Cancel activity display-label lookups and their Clerk transport when the reader leaves or the lookup budget expires. Clarify Worker test enrollment and fixture watch restarts.
- Withhold every provider hook defect on HTTP kit operations that withhold vendor text, including reviewed redaction and error facts. Report a read's HTTP 421 as retryable `unavailable` advice without resending; physical writes keep their existing refusal.
- Defer unhandled-rejection reporting until the microtask checkpoint finishes in the Worker example's Alchemy stack and local Wrangler configuration, avoiding false reports for rejections handled within that checkpoint. Existing deployments receive the behavior on their next deploy after adding the flag.
- Restore explicit additive-write annotations across Breeze and Google named tools, including Gmail draft creation. Kit writes can also declare reviewed idempotency hints independently of transport keys. Correct the affected migration notes, generated Google Conventions punctuation, and sentence boundaries in Google failure messages. Partial Docs creates and oversized successful write replies carry one unknown-outcome sentence with recovery advice.

  Align auth recovery advice with program write accounting for proven resource refusals. Auth failures after entering a write with no call-owned dispatch, including credential refusals, static-OAuth refresh failures, and remote MCP connect/initialize 401s, report unknown outcomes and require reconciliation. Count kit auxiliary requests without physical read proof as call-owned when settling failures, including 503 and unavailable responses.

  Treat undefined plain-object properties as absent during input validation, without mutating caller arguments or copying dates, byte arrays and class instances. A throwing input getter is a validation refusal. An evaluation failure no longer disables a cached validator for later calls. Omitted destructive hints keep the conservative default.
- Accept equivalent Sheets append ranges and numeric or lexical Gmail id ordering in offline evaluation graders. Add negative controls and disclose all saved-trial regrades alongside unchanged original results.
- Close active Node response connections promptly after shutdown drain, including completed SSE streams, without a keepalive tail or a false shutdown deadline failure. Preserve normal keepalive and the configured shutdown deadline.
- **Breaking:** Send downstream OAuth token, registration and revocation POSTs through the owned one-attempt transport on Node, including an explicitly configured proxy. Refuse unsupported Node hosts before code/refresh claims, retain native discovery GETs and Workers fetch, and withhold credential transport diagnostics.
- Keep scoped OAuth polls from discarding unrelated full-refresh results or their bounded recovery, while retaining the newer polled connector row.
- List every declared agent and its pools with supported credential types, distinguish an absent token module from an unissued token, and show payload-free last-seen observations sampled within a minute from successful OIDC or agent-token endpoint admission, with best-effort recording bounded to 500 ms or the shorter probe deadline.
- Expose reliable Planning Center collection totals as page.total on named and
  paged hatch reads, while preserving opaque continuations and omitting invalid
  optional totals. Stop suggesting excluded applications' unavailable tools in
  generated guides and hatch discovery.
- Prefer exact API resources across versioned namespaces while retaining authored tools, compound resource names and existing action-query relevance (#1030).
- Strengthen Vercel response value withholding while preserving useful metadata and one-attempt write handling.

### Removed

- **Breaking:** Remove the `@zackbart/connecta/providers/basecamp`, `/providers/intercom`, `/providers/linear`, `/providers/revenuecat`, and `/providers/wispr-flow` subpath imports. Replace these presets with generic `remoteMcp()` entries using the [hosted MCP migration guide](https://github.com/zackbart/connecta/blob/main/documentation/hosted-mcp-migration.md), preserving connector ids, credential ownership, scopes, regional URLs, and read-only restrictions.
- **Breaking:** Remove the hosted halves of Stripe, Vercel, Cloudflare, Notion, Mixpanel, and GitHub, hosted drift checks, reviewed classification and UI drift reports. Old hosted selectors require generic `remoteMcp()` entries; `classify` requires `ConnectaConfig.classification`. GitHub now exposes seven REST tools after its standard-surface migration; its 26 former hosted tools are removed. Remote source classification now uses fail-closed annotations only. The hosted MCP migration guide maps each former URL, auth mode, headers and scope to a separate generic connection beside its API connector.
- **Breaking:** Remove the Infisical, Notion, and Mixpanel providers and their package exports.
  Use generic `remoteMcp()` entries for Notion and Mixpanel hosted servers;
  Infisical has no maintained replacement. See the provider migration for 0.35.

### Security

- **Breaking:** Preserve one-attempt write behavior and conservative unknown outcomes across HTTP providers, custom connectors and remote MCP. Credential renewal, redirects and recovery handoffs cannot replay a dispatched write or erase its uncertainty. Reads retain their supported recovery paths. Apply the configured sensitive-field policy before returning provider results and retain caller, admission and redaction context across provider boundaries. See the [0.35 provider migration](https://github.com/zackbart/connecta/blob/main/documentation/provider-migration-0.35.md) for provider-specific behavior changes.
- Bound inbound adapter authorizations to 16 per loaded core in a process or Worker isolate across MCP, agent, operator, and browser OAuth routes. Saturation fast-refuses with retryable 503 `authentication_busy` and `Retry-After: 1`, before adapter or SDK work. Preserve prompt subscription-listen refusal under a full MCP execution pool and account for authentication I/O through actual settlement.

  Keep admission charged until authentication I/O and cancellation settle. After the hard deadline plus one second of grace, move stalled work into a separate allowance of 16 abandoned operations; refuse new work while it is full, log `authentication_abandoned_saturated`, expose both counters in `/health`, and bound outstanding authorizations to 32. Release a charge exactly once: when its work settles, or when a `FinalizationRegistry` finalizer shows that nothing can ever settle it, as after Cloudflare cancels an invocation's I/O. That release is eventual, never timed, never happens while a caller, middleware, or other handler can still settle the work, and logs `authentication_unreachable`; `/health` reports `admission.authentication.unreachableRelease`. The Worker example sets `enable_weak_ref`, which exposes `FinalizationRegistry` before the 2025-05-05 compatibility date; without it, only settlement releases a charge. Return Access and agent-token deadline refusals promptly without losing native-operation accounting. Cache Clerk domain/gate verdicts only after completed, uncancelled checks. Bind all Clerk SDK fetches to the owning request and authentication deadline, close response bodies before returning buffered data to the SDK, and preserve Worker disconnect cleanup through the invocation context.
- Move CCB v2 onto the shared provider kit, preserving its tools, requests, OAuth diagnostics and characterized results. Apply the deployment's sensitive-field policy before every projection, closing nested-value gaps in custom fields, event guest counts and scheduling metrics.
- Bind signed continuations to the admitted caller and pool owner when a connection's downstream identity varies per caller. Refuse a continuation from another identity before sending a downstream request.
- Override undici to 8.12.3 in the Eve helper's development and test install, for GHSA-xjj6-f33q-929c, GHSA-4qv8-2p9j-2685, and GHSA-f72v-6w45-q472. The published helper's dependencies are unchanged. Eve 0.83.0 requires undici 8.10.2, so a deployment that installs Eve receives that version unless it overrides undici itself.
- Withhold complete signing values written with character references in provider text and reviewed links.
- Harden credential and private-argument withholding across provider results, errors, continuations and program outputs.
- Value safety now takes its most protective choice when sent-secret redaction changed a value it decides on: a resource type, a record's label or type, an environment entry, a URL's scheme or parameter name, a streamed row's field name, a response's Content-Type, or the public prefix of a credential (such as `sk_live_`, `whsec_` or a signing parameter's name) whose remainder follows. Echoed sensitive header lines are read before an echoed value in them is replaced, so their whole value is withheld. Such a response may withhold more than before; other responses are unchanged.
- Sent-secret redaction no longer renames vendor field names before result safety runs. Provider kit responses keep their field names and have every value redacted, so value safety and projections find each field by the name the vendor gave it; response header names are kept the same way, with their values redacted. Field names are still checked for sent secrets before results, failures and program values reach the agent. The reviewed field-name exemption that Docs, Slides, Sheets and Drive declared is no longer needed and is removed.
- Update zod to 4.6.6 to pick up an upstream fix for memory use when validating oversized collections.

## 0.34.1 — 2026-10-19

Connecta 0.34.1 is a patch release with a security fix. The Cloudflare provider passed stored AI Search crawler headers through unredacted, including on the routes 0.34.0 already served, so any caller allowed to read those resources could see header values that may carry credentials. 0.34.1 withholds them, along with conditional firewall match credentials, Vercel daemon probe headers, setup-form defaults and payment client secrets, and refuses Cloudforce One match responses that have no published schema before any request is sent. Deployments that use the Cloudflare or Vercel providers should upgrade.

Connectors can now set `readOnly: true` (#895). A read-only connector serves only reviewed reads on every endpoint, maintainers' plain `/mcp` included; write and unclassified tools are hidden from discovery and refused on every call path. It combines with endpoint and pool `readOnly`, and the default is unchanged. The Stripe guide now shows both setups side by side: OAuth to Stripe's hosted MCP, or a secret or restricted key through the REST connector, with or without `readOnly`. A new maintained Intercom provider supports personal OAuth or a shared bearer token in the US or EU region; its schemas are not pinned yet because Intercom's catalog requires authentication to list.

Catalog drift no longer counts as connector health (#867): a drifted connector reads Connected and stays out of Needs attention, while drift details remain on the connector page and in Activity. Connector cards, counts and the attention list keep their last verdict and position while details reload, and the top bar is more compact. Drift detection itself is corrected (#884): reordered schema arrays no longer report false changes for schemas pinned in the new format (existing pins keep their original hashing until re-reviewed), plan-gated tools can be marked optional, schema coverage is reported honestly, failed fingerprints mark verification unavailable instead of keeping a clean report, and per-person connectors keep separate observations. The Linear, Mixpanel, RevenueCat and Stripe reviews are reconciled with their live hosted catalogs and pin schemas; Mixpanel's Get-Events, Get-Dashboard, List-Cohorts and Get-Metric serve as reads again without deployment overrides, so a `classification: { mixpanel: { "Get-Events": "read" } }` override can be removed. Upgrading from 0.34.0 needs no configuration, storage migration or token rotation.

### Added

- Add a maintained Intercom hosted MCP provider with explicit US/EU region selection, personal OAuth or shared bearer-token auth, reviewed tool classifications, and guidance for sensitive support data and optional Fin Operator actions. Permission-gated Fin tools are optional for missing-tool drift while present tools retain classification checks. Schema coverage reports present reviewed tools as unpinned. Schema digests remain unpinned because anonymous catalog discovery requires authentication.
- Add optional connector-level `readOnly` to every connector and maintained provider, enforcing read-only discovery and calls on every endpoint. Show the policy in the operator UI and clarify Stripe OAuth and API-key setup.

### Fixed

- Correct catalog drift reporting with schema coverage and verification states,
  identity-partitioned observations, optional gated tools, and versioned schema
  set canonicalization that preserves existing pins. Detect documented tool
  access changes and stale unclassified acknowledgements in provider checks.
  Operator refresh responses include the catalog comparison from that refresh,
  so hashing failures and changed schemas cannot return an earlier clean report.
  Provider pin assertions select the stored digest format, and a generated-roster
  guard verifies every pin against captured schemas and rejects input/output drift.
- Reconcile the maintained Linear catalog with hosted label lifecycle, inbox, saved view, triage, and diff tools. Preserve plan-gated customer requests, review the documented customer-needs read, and pin the observed hosted schemas so later changes fail closed.
- Refresh reviewed hosted Mixpanel schemas so Get-Events, Get-Dashboard, List-Cohorts, and Get-Metric remain available to read-only endpoints without deployment overrides. Review the limited-beta Get-Audit-Log as a read, retain Fill-Event-Metadata as a write, and classify Get-Experiment as destructive because its optional computations can persist results and auto-conclude experiments.
- Keep catalog drift informational, keep each connector's last verdict on every operator view while its details are read again so cards, counts and the attention list stop bouncing, keep attention rows in configuration order as their verdicts settle, safely hold prototype-named connector IDs, keep card and detail headers and Overview attention text on single lines with accessible ellipsis, including long connector ids, auth scopes and Read-only badges, reserve the card action footer and empty tool bar row, and compact the top bar for long deployment names and all page tabs.
- Refresh Vercel and Cloudflare REST contracts and value-safety reviews, withhold conditional firewall match credentials, stored AI Search crawler headers and daemon probe headers, setup-form defaults, and payment client secrets, refuse schemaless Cloudforce match responses before dispatch, admit two stateless Cloudflare POST reads, classify hosted Cloudflare documentation search as read-only, and reconcile Vercel's complete hosted tool inventory.
- Review RevenueCat subscription-group listing, audience preview, and paywall screenshot rendering as reads, pin four live schemas, and clarify permission-gated catalogs and conservative credential-validation routing.
- Refresh Stripe hosted MCP tool reviews for money movement, recipient setup, Atlas formation, and renamed feedback; remove retired reviews, pin captured schemas for drift detection, and document account, mode, and human-confirmation requirements.

## 0.34.0 — 2026-10-16

Connecta 0.34.0 rebuilds the operator UI around an Overview with connector health, endpoints, people and agents, a Needs attention list with fix prompts, and a connection map (#867). Maintainers now land on Overview at `/`; Endpoints moves to `/endpoints`, and `/access` redirects there. Update bookmarks, links and browser automation that expected Endpoints at `/`. Members still get their member page on every operator page path. The upgrade steps are in `documentation/migration-0.34.md`.

The redesign carries through Connectors, Endpoints, the access matrix, Tokens, Settings, Activity and the member page, with warm neutral surfaces, one accent, self-hosted Hanken Grotesk and JetBrains Mono, and light and dark themes. Configuration uses tiles, connector tools open in a schema drawer, Activity groups calls by request, and Account holds Sign out and Change token. Default browser titles now join the product and owner with `·`; set `branding.pageTitle` explicitly if an integration needs the old title. Custom titles stay unchanged. Activity outcome links can use `failed` or `succeeded`; older exact outcome values still filter by that value. Custom activity stores may optionally report `describe().optionSources.retentionDays` as `"config"` or `"default"` so Settings can distinguish an explicit retention setting; existing stores need no change.

Agents in a pool without an `owner` no longer discover Google Workspace connectors whose `subject` is a mapping function (#873). Those connectors previously appeared but failed calls with `auth_required`; now they are absent from discovery, search, describe, skills and code mode, and calls by address fail `unknown_address`. Saved program returns are rechecked too. To give an agent Workspace access, use a pool with the intended person's Workspace address as its `owner`, such as `alice@example.com`; do not add an owner to a shared pool just to restore discovery. People, agents in owned pools and fixed-subject connectors keep their behavior.

Pools can now take a one-line `description` of 1 to 500 characters, appended to that pool's MCP instructions after `This endpoint: ` (#872). Pools without a description and plain `/mcp` keep their instructions. The auth guide now documents group tiers: pick the most capable pool everyone present is cleared for, use the base pool when anyone is unknown, and build personal pools on that person's highest tier (#875). Shipped docs also correct operator, provider and deployment guidance (#866). Repository development and CI now use pnpm (#877); installed deployments, the Node template and npm publishing keep using npm. Upgrading from 0.33.0 needs no storage migration or token rotation. Deployments that do not use the operator UI or mapping-subject Workspace connectors in owner-less agent pools can ignore the UI and discovery migration steps; all new configuration fields are optional.

### Added

- Add an Overview page as the maintainer's landing page at `/`: a status pill and stat cards for connector health, endpoints, and people and agents, a "Needs attention" list that links each problem to its existing fix with a copyable fix prompt, and a connection map of callers, endpoints and connectors that traces what a node reaches on hover or focus and opens its page on click. Endpoints moves to `/endpoints`, and `/access` now redirects there. Members still get their member page on every path.
- Pools take an optional `description`: one line of plain text, 1 to 500 characters, that `/mcp/<pool>` and `/agent/<pool>` append to their MCP instructions after `This endpoint: ` so the model learns that endpoint's scope. Plain `/mcp` and pools without one keep the shared instructions, and `describeConfig()` lists each pool's `description` (`null` when unset).

### Changed

- The operator UI's Activity page and the member page ("Your connections") follow the calm redesign (#867). Activity shows counts and a calls-over-time strip, filters with a search box, an All / Failed / Succeeded control and connector and source chips instead of select menus, and rows grouped by request with one status dot, the caller as a person or agent chip, a connector monogram, the tool, and duration and size; a row opens for the rest of what was recorded. A connector's Activity tab uses the same rows. The member page shows the signed-in email, endpoints as cards, accounts with distinct monograms and aligned status badges, and a compact shared list. The Activity outcome filter now takes `failed` or `succeeded`; an older exact outcome value in a link still filters by that value.
- An agent in a pool without an `owner` no longer sees Google Workspace connectors whose `subject` is a mapping function: they are absent from discovery, search, describe, skills and code mode, and a call by address fails `unknown_address`, as for a personal connector. Before, the agent saw them and every call failed `auth_required`. People in the same pool, agents in owned pools, and fixed-subject connectors are unchanged (#870).
  
  Paging a saved program return rechecks every connector contributing to search counts, ranking, term analysis, or guidance, including matches outside the returned page and connector references when no tools matched. Removing a pool owner therefore also hides those saved contributions from agents.
- Document group tiers in the agent pool layout: a chat gets the most capable tier everyone present is cleared for, tiers nest by spreading tool lists, the base pool is the lowest tier and the fallback for anyone unknown, a tier can double as a team pool for the people cleared for it, and personal pools build on their person's highest tier. Shorten the README to the visual overview.
- The operator UI and the pages connecta renders for people (sign-in, no access, OAuth results, 404s) take a new look: warm neutral surfaces, one indigo accent, soft cards, status pills, and Hanken Grotesk with JetBrains Mono for values, in light and dark. The fonts stay self-hosted. The top bar puts the sections, Search, Appearance and a new Account button on one row; Sign out and Change token now live under Account. The drawn connecta mark shows only on an unbranded deployment; a configured `favicon.svg` shows instead. A custom accent derives readable button text and dark-mode link color from itself.
- The operator UI's Connectors page shows a card per connector with its status, Shared or Per person badge, a read/write tool bar and its last call, filtered by All, Needs attention or Healthy. A connector's page opens with its status and badges; Tools filters by Read or Write and opens a schema in a side drawer, and Connection shows authentication facts, a credential card with its masked last four, and diagnostics as tiles (#867).
- The operator UI's Endpoints, access matrix and Tokens pages adopt the calm design. Endpoint rows show who can use them as an avatar stack, their connectors as monograms and their tools over a read/write bar, with a read-only pill only where it applies; client setup switches between Claude Code, Codex and JSON over one snippet. Matrix cells show the share of a connector they grant as a pie, read-only columns are hatched, and the Status and Runs as columns give way to a status dot and each cell's popover, which marks every tool read or write. Tokens rows show the agent mark, pool chips, a state pill and dates, with one primary action at most, and stack into cards on a narrow screen. Matrix shares count only live granted tools, show unknown coverage when the catalog is unavailable, and name both granted and total live counts for assistive technology.
- Develop the repository with pnpm instead of npm: `pnpm-lock.yaml` replaces `package-lock.json`, `pnpm-workspace.yaml` allows only the esbuild and workerd build scripts, CI installs with `pnpm install --frozen-lockfile`, and `check:security` runs `pnpm audit`. The published package, its install instructions, and the Node template still use npm, and releases still publish through `npm publish` with trusted publishing.
- Settings and the connector Configuration card show configuration as tiles instead of a key/value tree. Deployment facts are chips (name with server version, Writes allowed or Read-only, and a warning chip for unconfigured memory storage); sign-in shows provider tiles, an agent count and one Maintainers tile; features show on or off; headline limits draw large with an accent dot when set in code, and the remaining defaults fold into one "17 defaults" disclosure of grouped cards. Sizes read in decimal units with the exact byte count as a tooltip, and a null tool timeout shows the host-call timeout it falls back to. A connector's card adds an auth row: mode, header names, OAuth scope, API origins and OAuth endpoints as compact badges. The D1 and SQLite activity stores report whether code set `retentionDays`, and Settings marks retention set only then. Snapshot keys the UI does not map still appear as labelled tiles.
  
  Open deployments retain the Maintainers tile beside Open, with "None" when no maintainers are configured.
- The operator UI uses shorter copy throughout (#867): labels, empty and error states, confirmations, notices, gates and the OAuth callback and 404 pages, with no em dashes. Page titles separate with a middle dot. On the Overview, narrow stat tiles sit two up, the map draws a muted dash instead of "0 tools" for a connector whose catalog is unknown, and caller chips in the narrow list link like map nodes.

### Fixed

- Correct inaccurate guidance across the shipped docs, provider skills, and the usage skill: token-route statuses, OAuth control labels, meta-tool paging and timing, host-call budgets, error codes, doctor output and credentials, local `.env` use, Worker secrets and copied-repo setup, the 0.33 Node template script upgrade, and provider argument names and write classifications. Rewrite the README to explain people, agents, pools, and account ownership with diagrams, and drop the hero image.

## 0.33.0 — 2026-10-16

Connecta 0.33.0 makes pools the access model, and every deployment with inbound auth must change its configuration (#837). Work through `documentation/migration-0.33.md` before upgrading; it maps every removed option to its replacement. A new top-level `maintainers` list names the people who reach plain `/mcp` and administer the deployment. Each pool now has a static `members` list and serves exactly its `tools` to those members. Agents are declared by name in `agents`, each with one rotatable `cta_` token. Each removed option fails at startup with a message naming its replacement, so a deployment that starts has nothing silently ignored: `identity` (even `{}`) and its `connectorAccess`, `credentialAdministration`, `personalConnection`, `accessTokenManagement` and `activityAccess`, plus the top-level `grant` and pool `grant`.

Agents move from `/mcp/<pool>` to `/agent/<pool>`, which admits only a declared agent's `cta_` token for a pool it belongs to. `/mcp`, `/mcp/<pool>` and the operator routes refuse `cta_` tokens, so point every agent at `/agent/<pool>`. Deployments behind Cloudflare Access add one Access application for `<host>/agent/*` with a single Bypass policy, after which agents send only their token. Tokens issued by earlier releases stop admitting until trusted provisioning adopts each one for an agent (`AccessTokenManager.adopt`, or `npm run adopt-token` in the Node template). Creating, renaming and human-bound tokens are gone, along with `maxActive`. Programmatic callers construct `AccessTokenManager` with `{ agents }` and call `rotate` where they called `create`, and `revoke(agent, options)`. Activity names agents by name. Rotation is an immediate cutover. HTTP issue, rotate and revoke requests must send the observed slot revision as `expect`; a stale revision gets 409 `slot_changed`. `AccessTokenManager.rotate`, `revoke` and `adopt` accept optional `expect` and reject a stale revision with `AccessTokenError.code: "slot_changed"`. A pool can set `owner`, the Google Workspace address its agents act as, so one Workspace connector serves a pool per person. An agent never reaches a `subject` mapping function, so a 0.32 mapping that answered for machine tokens must move to `owner`.

This release also defines how to organize an agent's pools. Each agent has one Connecta connection whose client picks the pool per turn. The base pool `<agent>` holds shared connectors and is used in group chats, scheduled runs and anything else without exactly one identified person. An `<agent>-<user>` pool adds that person's own connector ids, and its `owner` is their Workspace address; it is used only in a one-on-one with that person. Never mount a second Connecta connection beside the first. The rules and an example are in the auth guide, "Organizing an agent's pools".

The shipped documentation is now written first for the agent running a deployment from the installed package (#858). `documentation/README.md` has an operator task index: add or remove a connector, organize an agent's pools, add a person, connect a shared credential, issue, rotate or revoke an agent token, upgrade, and diagnose with `connecta doctor`. Each row links to a self-contained section, and the Node template and Worker example route agents through it. Existing deployments should add the pointer line from the migration guide to their own `AGENTS.md`.

The operator UI is rebuilt as an admin console and a member page (#834). Maintainers land on Endpoints, which lists `/mcp` and every pool with who can use it, its tools grouped by connector and who each connector runs as. They also get Connectors with a connector × endpoint matrix, Activity, Tokens with one row per agent and in-row issue, rotate and revoke, and Settings. Old URLs redirect (`/access` to `/`, `/tools` to `/connectors`, `/config` to `/settings`). Pool members get one page with their endpoints and client setup, their own accounts to connect or disconnect, and shared connectors by name only; anyone else sees a No access page. A saved dark mode no longer flashes light on load, and private browsing no longer breaks token sign-in. The UI reads operator contract v2 from `GET /ui/api/config`, which is now the page's only gate: 401 when signed out, 404 for anyone who is neither a maintainer nor a member, and 200 with `role` otherwise. Contract v1 and its types are removed, and `/ui/data` and `/ui/connectors/<id>` are maintainer-only. The UI also recovers from transient Cloudflare Access and auth failures without a reload (#830).

Security: 0.29.0 through 0.32.0 buffered an unauthenticated POST carrying `Mcp-Method: subscriptions/listen` with no size limit before authentication, so an anonymous client could exhaust memory on deployments without an edge gate such as Cloudflare Access. Every MCP endpoint now authenticates before reading any body and caps the pre-dispatch read at 64 KiB. Stripe, Vercel, Cloudflare and Notion REST responses now withhold signed URL parameters, and writes that carry the redaction placeholder are refused before sending (#812, #818).

The release also fixes Notion property filtering, Gmail's charset notice under truncation, recovery of long caller idempotency keys, Cloudflare ownership lookups against call admission, and `callAdmission` values that silently disabled rate limits. Notion token connectors accept `callAdmission`, and the fake-vendor agent evaluations now run.

### Added

- Add the operator UI contract v2 types (`OperatorUiContractV2` and its pool, member, agent, connector and matrix types) from the pools-are-the-access-model decision, with maintainer and member fixtures; `GET /ui/api/config` serves it (see Changed).
- **Breaking:** Pools take an optional `owner`, the Google Workspace address agents in that pool act as on a Workspace connector (`gmail()`, `drive()`, `sheets()`, `slides()`, `forms()`, `docs()`) whose `subject` is a mapping function, so one connector serves a pool per person instead of one connector per mailbox. People always act as themselves through the mapping, in any pool. An agent acts as the owner of the pool it came through, resolved before and instead of the mapping, which is never called for an agent. An agent in a pool without an owner fails `auth_required` before any request leaves, and the message names no address. A fixed `subject` address still applies to every caller, agents included, and ignores owners. Nothing in arguments, headers, or programs can choose the owner. `owner` must be a Workspace email address, checked at construction by the rule a fixed `subject` uses, and `describeConfig()` pools add `owner` (`null` when unset). `/ui/api/config` serves the address only to an authenticated maintainer; an open deployment's anonymous caller reads `null`. Breaking for agents only: people and fixed subjects behave as before. In 0.32 a `cta_` token reached the mapping function, which usually answered `undefined` for a caller with no principal (`auth_required`). Now an agent never reaches it, so a mapping that answered for machine tokens, by token subject or otherwise, no longer applies; set that address as the `owner` of the agent's pool.
- Operator contract v2 `runsAs` for shared connectors now says where the credential lives (`vault`, `missing`, `oauth`, `config` or `unauthenticated`), so a credential supplied in deployment config, or a connector that needs none, is not shown as unsaved.
- Activate ten deterministic agent evaluations for Stripe, Notion, Cloudflare, and Vercel REST connectors, with state, recovery, pin, paging, and value-safety graders and saved evidence for offline regrading.
  
  Model Stripe idempotency by account and mode, reject refused named write attempts in read-only graders, bind analytics counts to their metrics, and align environment confirmation with its prompt. Replace fixture-invalid measurements with fresh live trials.
- Allow Notion token connectors to replace the default call-admission policy with `callAdmission`. The default remains 180 calls per minute and 3 concurrent. Malformed policies, including falsy values other than `undefined`, fail at construction for both token and OAuth connectors. Shared admission validation also rejects malformed nested budgets instead of silently disabling their limit.

### Changed

- Endpoints shows who can use each endpoint: `/mcp` lists its maintainers and each pool its members, people by name (or raw id) and agents as `agent:<name>`, with long lists collapsed behind "+N more". Tokens lists one row per agent declared in code with its pools, token state, date and last seen; issue, rotate and revoke keep their confirmations, a new secret appears once in a dialog, an unknown or aborted outcome is a failure notice that is never retried, and an agent missing from the live slot list cannot be acted on until a refresh lists it. Pool members get their own page with their endpoints and client setup, connect, reconnect or disconnect for their personal OAuth accounts, a credential form for personal credential slots whose Add, Replace, Test and Clear follow `manage.actions`, and the names of connectors shared with them. Every token and member action is checked again immediately before it is sent, so a slot list or contract refreshed meanwhile stops it, and a token operation with an unknown outcome disables that agent's controls until a refresh. Every token mutation, Issue included, sends the slot revision the operator confirmed against as `expect` (P3b of #837); a slot without a revision is never acted on, a contract revision that differs from the list's unresolves the slot, and a 409 `slot_changed` reads "Changed since you looked, refresh".
- The operator UI reads operator contract v2 and refuses v1. Endpoints lists `/mcp` and every pool, with an agent URL for pools that have agent members, and each expanded row shows who every connector runs as. Connectors adds a Matrix view of connectors by endpoint, where a cell opens its exact tools. Pool members see only their endpoints and client setup, and someone who is neither a maintainer nor a member sees a No access page. A shared connector's runs-as names where its credential comes from.
- **Breaking:** Agents move from `/mcp/<pool>` to `/agent/<pool>`. An agent endpoint admits only the built-in `cta_` adapter and a member agent of that pool, serves exactly the pool's tools with its `readOnly`, binds result handles to `/agent/<pool>`, answers a missing or invalid credential with a machine-only `WWW-Authenticate: Bearer` challenge, and publishes no protected-resource metadata. It never runs Clerk or Access and ignores cookies, Clerk handshake parameters, `ctx.access`, and Access headers. Only a raw pathname byte-equal to `/agent/` plus a pool name is an agent endpoint; every other path in the agent namespace (any case, escapes, doubled slashes, trailing slash, extra segments) is routed first and answers the pool 404 before auth, so no path Cloudflare Access bypasses as `/agent/*` reaches a human route. Breaking: `/mcp`, `/mcp/<pool>`, and the operator, connect, and callback routes refuse `cta_` tokens without reading token storage (401 on MCP and operator data routes, 403 on interactive-only routes), so point every agent at `/agent/<pool>`; `connecta doctor` checks `/agent/<pool>` for a `cta_` token and requires `--pool`, and the Node template's doctor checks `/agent/local-machine`. Deployments behind Cloudflare Access add one self-hosted Access application per agent hostname for `<host>/agent/*` with a single Bypass policy beside the Worker-level application, after which agents send only their `cta_` token (deploying guide, "Agent endpoints behind Cloudflare Access"). The `agent_not_maintainer` denial reason is removed.
- **Breaking:** Machine clients are agents declared by name in a new top-level `agents` option, each with one `cta_` token slot that operators issue, rotate, and revoke from `/ui/access-tokens`, the operator UI, or `AccessTokenManager.rotate` and `revoke`. Rotation is an immediate cutover: the old secret refuses on its next request, and of concurrent rotations exactly one returns a secret. The agent's slot is the only authority admission consults, and each operation commits by one compare-and-set on it and only moves forward: a rotation cancelled before its commit publishes nothing, and one cancelled after it moves the slot to revoked within one deadline that bounds every storage call of the operation, the commit's acknowledgement included (otherwise it reports the outcome unknown, never success; rotate again for a replacement secret). The request path deletes nothing it did not just write: superseded records and lookups stay behind, inert, so storage grows by one small record per rotation or adoption. A token admits only while it is bound to a currently declared agent, so removing a name stops its token on the next request. Admitted agents carry `identity.agent` (set only by the built-in adapter; any other provider returning `agent` is refused), have no principal and so no personal connectors, and are attributed in activity by agent name rather than token record id. Breaking: creating, renaming, and human-bound tokens are removed from the routes, manager, and UI; tokens issued by earlier releases stop admitting until trusted provisioning adopts each machine token for an agent with `AccessTokenManager.adopt(tokenId, agent)` (Node template: `npm run adopt-token`), which keeps its secret without rewriting the legacy record and takes a never-deleted claim so a legacy token is adopted by at most one agent, once, and human-bound tokens cannot be adopted; `accessTokens(storage, { maxActive })` throws; `describeConfig()` adds `agents` and drops `modules.accessTokens.maxActive`; grant callbacks that matched token record ids should match `identity.agent`. The Node template replaces `provision-token` with `npm run rotate-token -- <agent>` and declares `local-machine`.
- Record the decision that pools are the access model: maintainers alone use plain `/mcp`, pool members get exactly their pool's tools, agents are declared in code and reach `/agent/<pool>` with a `cta_` token, and a pool owner sets the Google Workspace account agents act as.
- **Breaking:** Management follows `maintainers` and pool `members` (#837). Shared credentials and OAuth grants, and agent token list, issue, rotate, and revoke, take an interactive maintainer; activity reads take a maintainer principal, interactive or not, within the optional `readGate`. A personal connector's own account may be connected and disconnected, always in the caller's own partition, by an interactive maintainer or by an interactive member of a pool containing that connector, through `authorize_connector` at their pool, the `/connect` link and callback, and `/ui/oauth/<id>` and `/ui/credentials/<id>`, which now admit such a member for their pools' personal connectors. Agents and other machine credentials manage nothing. Pool members get the private 404 on activity and token routes. A `cta_` credential is refused before token storage is read: 401 on activity data routes and 403 on interactive token-management routes. Breaking: `identity.credentialAdministration`, `identity.personalConnection`, `identity.accessTokenManagement`, and `identity.activityAccess` are removed and each fails construction naming its replacement; `describeConfig()` drops `identity`; the `ConnectaIdentityConfig` and `ConnectorPermission` types are no longer exported.
- **Breaking:** Add the 0.33 migration guide (`documentation/migration-0.33.md`), mapping every removed access option to `maintainers`, pool `members`, and `agents`, with agent endpoints, pool owners, token revisions, operator contract v2, and the 0.29.0–0.32.0 pre-auth listen fix. Add connecta's agent pool layout as a documented standard in the auth guide ("Organizing an agent's pools") and decision 0007: one Connecta connection per agent, a base pool `<agent>` with shared connectors and no `owner`, and an `<agent>-<user>` pool per person with that person's own connector ids and their Workspace address as `owner`. The Node template and Worker example agent guidance follow it. Breaking: the empty `identity` option is removed: `identity`, even `{}`, now fails construction, still naming each retired key's replacement. The Access bypass probe requires `--profile`.
- **Breaking:** `GET /ui/api/config` serves operator contract v2 and is the operator page's only gate: 401 with the auth challenge when signed out (an agent token gets the machine-only 401 every human route gives it), the private 404 for anyone who is neither a maintainer nor a pool member, and 200 with `role` otherwise. A maintainer gets the whole view: `root` and every pool with their members and directory labels, pool owners, every declared agent with its token slot and last activity, and a connector × endpoint matrix naming who each connector runs as. A pool member gets only their own pools and connectors, with their own connection state and the actions they may take. Contract v1, `you.grants`, `you.permissions`, `hasGrant`, and the `OperatorViewer` and `OperatorPool` types are removed; `you.interactive` remains, and `OperatorUiContract` now names v2. `/ui/data` and `/ui/connectors/<id>` stay maintainer-only. `/ui/oauth/<id>` gates each verb on its own hooks: connecting needs `startAuth`, `finishAuth` and `verifyState`, and disconnecting needs only `disconnectAuth`, so a connector provisioned out of band can be disconnected. `DELETE /ui/credentials/<id>` refuses to clear an empty partition or slot with 409 `credential_required`. `connecta doctor --config` reads v2 and refuses a member's view.
- **Breaking:** Pools are the access model (decision 0006). A new top-level `maintainers` list names the people who reach plain `/mcp`, which serves the whole catalog with the deployment `readOnly`, and the operator routes that administer the deployment (catalog, activity, shared connector auth, access tokens); it is required whenever an inbound provider other than the built-in agent-token adapter is configured. Each pool now requires a non-empty static `members` list and serves exactly its `tools` to those members, with no intersection against anything else. A reference is a bare principal id resolved in the namespace of the deployment's one interactive provider, `{ namespace, id }`, or `"agent:<name>"` for a declared agent; ambiguous, unknown, repeated, or misplaced references (an agent in `maintainers`) fail construction. A non-maintainer at `/mcp`, a non-member, and an undeclared pool get the identical 404 after auth, logged as `not_maintainer`, `not_pool_member`, or `pool_not_declared`; result handles stay bound to their endpoint and paging re-admits the caller. A pool member may connect their own personal connector in that pool through `/connect/<id>`, which starts directly for non-maintainers. Shared connector auth (issuing a link, starting, completing the callback, disconnecting, and writing a credential) requires a maintainer. Breaking: `identity.connectorAccess` (with its guarded `{ tool, requireReadOnly: true }` grants; use a `readOnly: true` pool), the top-level `grant` (use `maintainers`), and pool `grant` (use `members`) are removed and fail construction naming their replacement; `describeConfig()` drops `hasGrant` at the root and on pools and `identity.connectorAccess`, and adds `maintainers` and pool `members`; anyone neither a maintainer nor a pool member gets the private 404 on operator routes, and the member access the management and operator contract entries describe is all a member gets there. Agent members reach their pools at `/agent/<pool>` (agent endpoints entry) and are refused at plain `/mcp`; `connecta doctor --pool <name>` checks a pool, and the Node template (`CONNECTA_MAINTAINERS`, a `local-machine` pool for the `local-machine` agent, `npm run doctor`) and Worker example (`CONNECTA_MAINTAINERS`, a `ci` pool for the `ci` agent) are updated accordingly.
- **Breaking:** Agent token slots carry an opaque `revision` that changes on every commit to the slot (issue, rotate, revoke, adopt). `GET /ui/access-tokens`, the slot each mutation returns, and operator contract v2's `OperatorAgent.token` list it. Breaking: `POST` (issue or rotate) and `DELETE` (revoke) `/ui/access-tokens/<agent>` now require `{ "expect": "<revision>" }` as a JSON body (`DELETE` also takes `?expect=<revision>`); a missing or malformed `expect` is 400, and a slot whose revision differs is 409 `{ error, code: "slot_changed" }` before anything is minted or written. The slot's compare-and-set commits only from the slot with that revision, so a change landing between the read and the commit refuses the same way instead of being overwritten or revoked. `AccessTokenManager.rotate`, `revoke`, and `adopt` take the same optional `expect`; without it they behave as before. Each revocation stores a random, non-secret `revocationId`, so no two revocations store the same slot and a call recognizes only its own: of two conditional revocations of one slot, exactly one succeeds and the other is 409 `slot_changed`.
- Make the shipped documentation an operator entry point with self-contained connector, people, credential, token, pool, upgrade, and diagnosis procedures, and separate contributor references.
- Record a production Cloudflare probe showing that a path-scoped Access Bypass application for `<host>/agent/*` overrides a Worker-level Access application on that path only, with the edge's path matching and the pathnames the Worker receives, so `/agent/<pool>` can carry a single `cta_` credential behind Access.
- Rework the operator dashboard around Endpoints, Connectors, Activity, Tokens and Settings with a top bar, light and dark Geist typography, expandable endpoint tool lists, three connector tabs and catalog search. Preserve legacy links and existing permission gates.

### Fixed

- Operator pages apply a saved color scheme before first paint, through a small blocking hashed initializer, so a viewer who saved dark mode on a light system no longer sees a light frame. A deployment's pinned scheme still wins. Operator pages also load when browser storage throws, as in private browsing; a bearer token is then not remembered.
- Charge Cloudflare zone-ownership lookups for account pin enforcement to the
  connector's shared call-admission budget. An exhausted budget refuses the lookup
  and enclosing call before sending the lookup or target request. Keep the separate
  limits of three ownership lookups per call and 60 per five minutes per connector.
- Keep Gmail's unsupported-charset UTF-8 fallback notice in a separate `bodyNote` field on message, thread, and draft reads so body truncation cannot remove it.
- Give load-sensitive test setup, static scans and child processes explicit deadline headroom while preserving correctness, CPU budget and heartbeat assertions.
- Send selected properties to Notion as repeated `filter_properties` URL parameters for named page reads and data source queries, reducing response size while preserving the projected page title. Page reads whose deduplicated selection plus title exceeds Notion's 100-filter limit fetch all properties and project locally instead.
- Review 22 additional Notion hosted MCP tools from a live catalog, preserving write enforcement for mutations and documenting signed download and upload credentials.
- Recover operator pages from transient Cloudflare Access and auth-state failures without reloading. Distinguish unavailable identity lookups from rejected identities, prevent caching refusals, reconcile catalog and auth refreshes, scope and cancel bounded OAuth status polling, prevent queued focus recovery after sign-out, preserve shared passive retry throttling and backoff across Access refusals, coalesce passive returns through slow catalog/auth recovery with a 15-second admission deadline that releases Retry without aborting healthy pending reads, and show unreadable credentials as unavailable.
- Preserve caller-supplied REST idempotency keys up to the schema's 255-character limit in `uncertainCall.recovery` after an ambiguous write. Versions 0.31.0 through 0.32.0 echoed caller-supplied keys only up to 128 characters. Other recovery values retain their 128-character cap, and keys longer than 255 characters are still rejected before dispatch.
- Refuse malformed `callAdmission` policies at construction across connector and maintained provider factories, including custom connectors registered by a deployment. Only omission or `undefined` selects the documented default; `false`, `null`, `0`, and `""` no longer silently disable admission or select a default.

### Security

- Affected versions: 0.29.0–0.32.0. An unauthenticated POST with `Mcp-Method: subscriptions/listen` to `/mcp` or `/mcp/<pool>` was buffered with no byte cap before authentication and request admission, so an anonymous client could hold unbounded memory per request without taking an admission permit. Every MCP endpoint (`/mcp`, `/mcp/<pool>`, and `/agent/<pool>`) now authenticates first, and endpoint admission follows, before any body is read. Every pre-dispatch body read is bounded: classification reads at most 64 KiB, and past that connecta answers 413 with JSON-RPC code `-33006` and stops reading. A confirmed modern listen still takes no permit and is refused as unsupported; any other body carrying that header takes a permit before dispatch.
- Withhold the whole query and fragment of canonical Notion file links embedded in every REST response and error string, including Markdown and async results. Match only each URL's actual authority, preserving external proxies and look-alike hosts with ordinary parameters; AWS and Google signing parameter values are still withheld at any host. Refuse writes carrying the exact plain or encoded `[redacted]` placeholder in a Notion file link's own query or fragment before dispatch. Admission checks every adjacent Markdown destination, recognizes leading spaces, tabs, or one line ending, and respects balanced or escaped parentheses. Both scans stay linear. Split rich-text runs, encoded hosts or signing names, bare hosts without `//`, and userinfo before a file host are outside this scan's threat model.
- Withhold AWS SigV4/Google V4 signing-parameter values in every decoded Stripe, Vercel, and Cloudflare REST string, and generic credential-named URL queries/fragments only on reviewed diagnostic paths and vendor error text. Preserve ordinary code/key/token URLs in customer descriptions, metadata, billing text, DNS TXT, KV values and operator HTML. Refuse withheld URL destinations before every supported write transport, including decoded raw/base64 and multipart uploads, documented base64 JSON fields, and JSON object keys; scan every JSON key and value iteratively within the host's request-size limit without separate depth/breadth ceilings. Decode documented base64 fields once within their encoded length, retaining Cloudflare KV's 25 MiB value limit instead of applying the response cap. Cover indexed Vercel deployment lists and Cloudflare telemetry source payloads and invocation maps, with a pinned-operation guard for embedded-URL rules. Scan original escaped text and relative Markdown destinations before projections. Binary/base64 response bodies remain unchanged; Cloudflare omits envelope cursors that sanitizing would change. Notion retains its reviewed file-host and write-admission policy.

## 0.32.0 — 2026-10-14

Connecta 0.32.0 makes each endpoint simply writable or read-only, and lets a deployment keep chosen callers, such as an agent's token, off plain `/mcp` (#820, #821). A deployment can then give an agent one token and per-person pools, and the agent sees only the pool its client picks for each turn.

Every deployment must now choose `readOnly`, and this breaks existing configurations (#822). `readOnly` replaces the pool `trust` setting. The deployment's value applies to `/mcp`, and each pool inherits it unless it sets its own. A deployment that sets neither `readOnly` nor `trust` fails at startup and asks the operator to choose. One that still sets `trust` anywhere fails with a message naming `readOnly`. Replace `trust: "trusted"` with `readOnly: false`, and `trust: "read-only"` with `readOnly: true`. On a read-only endpoint, write tools are left out of search and describe, and every write is refused with `read_only_endpoint` before validation or dispatch, whether it comes from `call_tool`, `call_destructive_tool` or a program. That includes `call_destructive_tool`, which a read-only pool used to allow with host approval. On a writable endpoint, `call_destructive_tool` and programs write, and the MCP client owns approval. Guides are documentation and are not filtered, so a guide may name a tool the endpoint refuses. A deployment that set no `trust` used to let programs read only and allow host-approved direct writes. Choose `readOnly: true` to stop all writes, or `readOnly: false` to let programs write too. A pool that relied on the old read-only default now inherits the deployment's value, so set `readOnly: true` on every pool that must stay read-only. The Node template and Worker example set `readOnly: false`.

A new top-level `grant(identity)` admits callers to plain `/mcp` the way pool grants admit callers to pools (#824). Without it, everyone admitted today is still admitted. Only a literal `true` admits. A refused caller gets the same 404 as a refused or undeclared pool, and can still open any pool whose own grant admits it. Result paging and the operator UI's catalog and config reads apply the same grant, so a refused token cannot read the full catalog through `/ui`. OAuth protected-resource metadata stays public, so MCP clients can still discover where to sign in. Deployments that don't set `grant` need no changes.

`mixpanel()` gains a REST implementation, `via: "api"`, for what the hosted MCP server cannot answer (#825). It covers raw event export with a size bound, one user's activity stream, profile queries, saved Insights and Funnels reports, retention queries and event import. It authenticates with an operator-managed service account, takes `project_id` per call (with optional `defaultProjectId`) and lists the projects the account can reach. Profile updates are left out because Mixpanel's profile endpoint requires the project token, which service-account credentials alone don't provide. The hosted MCP implementation stays the default, so existing Mixpanel configurations are unchanged. A deployment that wants both declares two connections.

The release also adds `excludeApps` to `planningCenter()`, Gmail `get_attachment` and a maintained Wispr Flow provider, and updates the Notion connector to Notion's current limits and errors. CI now runs its checks in parallel, and the redaction tests no longer depend on wall-clock time.

### Added

- Let deployments configure a grant for plain `/mcp`, independently of named pools. Refusals use the same 404 as refused pools, result paging and operator catalog reads respect the grant while OAuth metadata discovery stays public, and the operator UI and configuration snapshot report whether it is configured.
- Read Gmail attachment text and small binary files with `get_attachment`. Attachment listings now expose immutable `partId` identifiers for reads across rotated download ids and for inline attachments. Binary content uses standard base64 for Drive uploads; downloads and whole results have explicit size limits.
  
  Parsed forwarded attachments include their headers and readable body after checking descendant sizes. MIME charset parameters accept whitespace and quoted values, unsupported charsets are reported, and inconsistent attachment byte counts are refused.
- Let `mixpanel()` use service-account REST APIs with `via: "api"` for reachable projects, bounded raw event export, profile activity and queries, Insights and Funnels reports, retention queries and event import. Existing hosted MCP configurations remain the default. Retention queries cap intervals at 90 only for day units, as Mixpanel documents.
- `planningCenter()` accepts `excludeApps`, a list of Planning Center products the connection never reaches, such as `["giving"]` for a deployment that keeps agents away from donor and financial data. An excluded product's named tools leave the catalog; the description, usage guide, and version pins stop naming it; and `pco_api_get` and `pco_api_mutate` refuse its paths with `provider_permission_denied` before sending, checked against the exact URL the transport would fetch. While any product is excluded, a hatch path must be literal (no dot segments, empty segments, backslashes, whitespace, or percent-encoded delimiters), and the connection also removes the People list tools and refuses People lists, list results, rules, and conditions by path or `include`, since a list's conditions can draw on any product; refuses webhook event and delivery payloads and any change to an existing webhook subscription; and accepts a new subscription only to a reachable product's event. Any product except People can be excluded; an unknown name or People throws at construction. The default excludes nothing and is unchanged. Exclusion does not hide records copied into a reachable product by the church's automations or staff, such as People workflow cards a Giving automation creates for first-time donors, notes, or custom fields; for a hard boundary, use a personal access token from a user with No Access in the excluded product, since Planning Center sets permissions per product for each user, and treat `excludeApps` as defense in depth.
- Add a maintained Wispr Flow hosted-MCP provider for OAuth access to Notetaker meetings, Scratchpad notes, calendar events and tasks, with reviewed tool classification and account-specific usage guidance.

### Changed

- Run CI checks in parallel, cancel superseded PR runs, and request snapshot updates explicitly while preserving the full check gate.
- **Breaking:** Each endpoint is now writable or read-only, set by a plain `readOnly` boolean that replaces pool `trust`. The deployment's `readOnly` sets `/mcp` and is required for this release: a deployment that sets neither `readOnly` nor the removed `trust` fails at startup with a configuration error asking the operator to choose `readOnly: true` or `readOnly: false`. Each pool inherits the deployment value unless it sets its own, in either direction. The client owns approval. A writable endpoint (`false`) behaves as a `trusted` pool did: `call_destructive_tool` and `execute_code` programs write (program writes stay capped by `execute.maxWrites`), `call_tool` still refuses writes, and `execute_code` is annotated `readOnlyHint: false, destructiveHint: true`. On a read-only endpoint (`true`), write tools are absent from `search_tools` results, `connecta.search`, and `connecta.describe`, and every write call through `call_tool`, `call_destructive_tool`, or a program is refused before validation or dispatch with the new code `read_only_endpoint` (`retryable: false`, no `nextAction`); reads still run, and `execute_code` is annotated `readOnlyHint: true, destructiveHint: false`. Guides are documentation and are not filtered: provider `SKILL.md` and usage guides, surfaced through `queryAnalysis.guideSummary`, `skills`, `connecta.skill`, and skill `resources/read`, may still name tools a read-only endpoint refuses. `tools/list` stays six tools on both. Resource reads, grants, `connectorAccess` (including guarded `requireReadOnly` grants), classification, and `execute.maxWrites` are unchanged. `describeConfig()` and the operator UI report `readOnly` instead of `trust`, and programs no longer receive `destructive_tool_requires_approval`, which remains `call_tool`'s refusal of a write on a writable endpoint.
  
  To migrate, set `readOnly` explicitly in deployment code and remove every `trust`; a config that still sets `trust`, on the deployment or a pool, fails at construction with a message naming `readOnly`, and one that sets no `readOnly` fails too. Replace `trust: "trusted"` with `readOnly: false`. Replace `trust: "read-only"` with `readOnly: true`, and note that a read-only endpoint now also refuses writes through `call_destructive_tool`; a pool that should still allow host-approved direct writes but no program writes has no equivalent and must choose. A deployment that set no `trust` was read-only for programs and allowed host-approved direct writes; choose `readOnly: true` to keep it from writing at all, or `readOnly: false` to let programs write too. Pools that relied on the old read-only default inherit the deployment value, so set `readOnly: true` on each pool that must stay read-only under a writable deployment. The Node template and Worker example now set `readOnly: false`, and `connecta init` asks operators to choose.

### Fixed

- Make redaction regression tests robust under machine load with CPU scaling, exact output and low-heap checks, without adding production instrumentation.
- `notion()` over an integration token now splits text longer than Notion's 2,000-character rich-text run limit into consecutive runs in `integration_create_page` and `integration_append_blocks`, instead of sending a request Notion rejects, and refuses text no single value can carry. Failures follow Notion's current contract: a 429 whose reason is `public_api_request_blocked` is no longer retryable, the retry window falls back to the body's `additional_data.retry_after`, a 403 names the workspace block limit, a 5xx on a write that Notion reports as committed names the created object or appended blocks so the caller reads them instead of repeating the write, and a 5xx on a write that carries Notion's `retry_guidance` relays it, unless the operation withholds Notion's error text, and is not retryable. A data source query stopped at Notion's 10,000-result cap reports `incomplete: true` from `integration_query_data_source` and `page.hasMore` without `page.next` from the generic read. Projections name native Notion icons and custom emoji and read an `unsupported` formula or rollup value as `null`. The OAuth connector classifies `notion-ai-search`, `notion-get-self`, `notion-get-tool-access`, and `notion-download-skill` as reads. The guide routes whole-page reads and Markdown writes through the page Markdown endpoints.

## 0.31.0 — 2026-10-09

Connecta 0.31.0 lets the auth mode choose how Stripe, Notion, Cloudflare and Vercel connect (#801). `auth: { type: "oauth" }` connects the vendor's hosted MCP server, OAuth only. A key connects Connecta's own REST connector with an operator-managed credential: Stripe `apiKey`, Notion `token`, Cloudflare `apiToken` or `globalApiKey`, and Vercel `token`. Each implementation is now complete on its own. This replaces the 0.29 split, in which the hosted server owned writes and the REST surface refused them, so a Cloudflare API token could not change a DNS record. Decision record 0005 explains the choice. Deployments that use none of these four providers need no changes.

The timing comes from Stripe. Its hosted MCP server stops accepting `sk_` secret keys and untagged `rk_` restricted keys on 2026-10-31, so a deployment that sends one of those keys to `mcp.stripe.com` loses Stripe on that date. Upgrade before then. Stripe still documents agent-tagged restricted keys for its MCP server, but Connecta's hosted Stripe connection is now OAuth only, and every Stripe key, tagged or not, uses the REST connector. For these four providers, Connecta no longer sends a bearer key, literal header or operator credential to the hosted MCP server. Other hosted providers, such as RevenueCat, Mixpanel and GitHub, are unchanged.

Every key connector serves the same four tools. `<vendor>_api_search` and `<vendor>_api_details` read an operation index compiled from the vendor's pinned OpenAPI document. `<vendor>_api_read` and `<vendor>_api_write` check each call's path and parameters against that index before sending it, and return `{ status, data, page? }`. The read tool admits GET plus reviewed read-only POSTs such as Stripe's invoice preview, Cloudflare analytics and Vercel observability queries. Each vendor keeps a few named tools. Stripe POST writes send the caller's `idempotencyKey`, or a generated one, as `Idempotency-Key` and return it; DELETE writes send none. When a deadline interrupts one of those POST writes, or its outcome is otherwise unknown, `uncertainCall.recovery` carries the generated key, or a caller-supplied key of at most 128 characters. A longer caller key is still sent to Stripe but not echoed there, since the caller already has it. Every Stripe request, v1 and v2, sends `Stripe-Version: 2026-09-30.endive`, the pinned index's version, whatever the account's default API version. Response shapes and accepted parameters follow that version, so check the fields programs rely on with `stripe_api_details`. Stripe's `connectedAccount` now works with an operator-managed key. `npm run providers:check` reports when a pinned index falls behind the vendor's live document.

Most existing configurations of these providers need edits. `auth` is now required, with no default, and omitting it throws an error that lists the valid types. `surface` is removed from Notion, Vercel and Cloudflare, along with Cloudflare `authentication` and its `credential` override. Stripe loses literal `headers` auth and hosted `credential` auth. Cloudflare bearer-token auth to `mcp.cloudflare.com` is removed, so those deployments move to `apiToken` and its REST tools. A credential stored under the same connector id carries over; run its Test action after upgrading.

Tool names change on the key paths. Cloudflare's `cloudflare_api_get` and `cloudflare_api_mutate` become `cloudflare_api_read` and `cloudflare_api_write`. `verify_api_token` and `verify_global_api_key` become `verify_credential`. Cloudflare's 23 hand-written reads give way to `cloudflare_api_read`, which returns unprojected results. Vercel's `vercel_api_get` and `vercel_api_mutate` become `vercel_api_read` and `vercel_api_write`, and `verify_project_domain`, `remove_project_domain` and `delete_deployment` are removed. Notion's token connector drops eight `integration_*` tools in favor of the generic ones. Stripe keeps its tool names with Connecta's contracts, but natural-language Sigma, metrics, docs search, the planner, reports and feedback exist only on the OAuth connection.

Several exports are removed. Cloudflare loses `CloudflareApiOptions`, `CloudflareMcpOptions`, `CloudflareConnectionOptions` and `CloudflareAuthentication`, plus `CLOUDFLARE_DNS_RECORD_TYPES` and `CLOUDFLARE_CONTENT_DNS_RECORD_TYPES`. Notion and Vercel lose their `ApiOptions`, `McpOptions` and `ConnectionOptions` types, and Stripe loses `StripeHeaderOptions`. Each `<Vendor>Options` is now a union of per-auth types, such as `StripeApiKeyOptions`, `NotionTokenOptions`, `VercelTokenOptions` and `CloudflareGlobalApiKeyOptions`.

A Cloudflare Global API Key reaches every account and zone its user can reach. `auth: { type: "globalApiKey" }` therefore requires `pin: { accountIds, zoneIds }` unless the configuration states `unpinned: true`. It never writes `/user` or `/memberships`. Pins deny by default and also apply to GraphQL tags and list results. An operation that names no account or zone is refused unless it was reviewed as safe. Pins are optional for scoped API tokens. A Global API Key cannot reach R2.

Every key connector applies one reviewed value-safety table. No REST tool response, success or error, returns a credential that grants access to the vendor or a third party, or a stored secret value. Operations that mint or hand out credentials are refused before they are sent. Stored secrets read as `"[redacted]"`. URLs that act as capabilities keep only their scheme and host, or lose their signing parameters. Reviewed operations withhold the vendor's error text unless their review keeps it. Results therefore lose fields they used to return. Stripe withholds client secrets, webhook signing secrets, Issuing card numbers and CVCs, and Checkout Session URLs other than those of guest payment sessions. Notion strips the signatures from pre-signed file URLs, so a returned file URL no longer downloads. Vercel returns `"[redacted]"` for environment values and header rule values. Cloudflare redacts Hyperdrive passwords, dispatch binding values and transform-rule header values. The guarantee assumes an honest vendor server and covers only the REST key connectors. Secrets that people type into free text, names or identifiers are out of scope. Hosted OAuth connections fall outside it: they return what the vendor's server returns, under Connecta's existing credential and `writeOnly` redaction.

The four provider entries now carry both transports and a pinned index. Measured gzip, Stripe grows from 171 KB to 243 KB, Notion from 191 KB to 216 KB, Vercel from 190 KB to 231 KB and Cloudflare from 193 KB to 338 KB, all within their stated caps. Vercel admits only reviewed and approved MCP clients to its hosted server. If it refuses authorization for that reason, the deployment needs Vercel's approval or a token connector. Vercel's hosted connection now lists its four environment variable tools. The two that can return decrypted values are classified as writes. Cloudflare's hosted `execute` is always a write, so a read-only pool on a Cloudflare OAuth connector reaches only `search`. Use an API token for read-only API access. Agent evals against fake vendors for all four providers are planned. `documentation/provider-auth-migration.md` gives the step-by-step migration for each provider.

### Changed

- **Breaking:** `cloudflare()` now requires `auth`, which selects the implementation. `auth: { type: "oauth" }` connects Cloudflare's hosted MCP server (`search` and `execute`), OAuth only; bearer-token and credential auth to `mcp.cloudflare.com` are removed. `auth: { type: "apiToken" }` and `auth: { type: "globalApiKey" }` connect Connecta's own REST connector to the v4 API with an operator-managed credential: `cloudflare_api_search` and `cloudflare_api_details` read a pinned Cloudflare API index (3,336 operations, deprecated ones dropped), `cloudflare_api_read` (GET plus 47 reviewed read-only POSTs such as analytics, Analytics Engine and Log Explorer SQL, and KV bulk get) and `cloudflare_api_write` check every call against that index before sending it and return `{ status, data, page? }` with the envelope unwrapped, and the named tools are `verify_credential`, `list_accounts`, `list_zones`, `graphql_query` (read-only, refuses mutations), and `cloudflare_api_upload`. `accountId` and `zoneId` fill path placeholders; `pin: { accountIds, zoneIds }` restricts every call by default deny (an operation naming no account or zone is refused unless reviewed safe), including GraphQL tags and list results, and is required for a Global API Key unless `unpinned: true`. A reviewed value-safety table derived from the pinned spec gives every credential-bearing operation a verdict: credential producers (API tokens, Access service tokens, R2 temporary credentials, signing keys, direct-upload URLs, and more) and payment secrets are refused, stored and embedded secrets and environment and plain-text binding values are redacted on every method and tool, and operations that take or return credentials withhold vendor error text; URL Scanner captures are refused; a pinned connector's GraphQL documents hold one query and only fragments it uses, and a key-name, typed-secret, and URL-credential heuristic backs it up; a Global API Key never writes `/user` or `/memberships`. `surface`, `authentication`, `credential` overrides, the API-token mutation refusals, `verify_api_token`, `verify_global_api_key` (now `verify_credential`), `cloudflare_api_get`, `cloudflare_api_mutate`, the 23 hand-written reads from `get_zone` and `list_dns_records` to `list_pages_domains` (use `cloudflare_api_read`), `CLOUDFLARE_DNS_RECORD_TYPES`, `CLOUDFLARE_CONTENT_DNS_RECORD_TYPES`, and the `CloudflareApiOptions`, `CloudflareMcpOptions`, `CloudflareConnectionOptions`, and `CloudflareAuthentication` types are removed. See the provider auth migration guide.
- Record that the auth mode selects the provider implementation: OAuth uses the vendor's hosted MCP and keys use a Connecta REST connector, superseding the hosted MCP ownership rule for Stripe, Vercel, Cloudflare and Notion (decision record 0005). Each provider's change is its own entry.
- **Breaking:** `notion()` now requires `auth`, which selects the implementation, and `surface` is removed. `auth: { type: "oauth" }` connects Notion's hosted MCP server as the signed-in user, OAuth only, with the same reviewed catalog. `auth: { type: "token" }` connects Connecta's REST connector to `api.notion.com` as an internal integration with an operator-managed token: `notion_api_search`, `notion_api_details`, `notion_api_read`, and `notion_api_write` reach every operation in a pinned Notion API index (with the sent `Notion-Version` pinned to it), check each call against it before sending, admit Notion's read-only POST queries on the read tool, and return `{ status, data, page? }`, where `page.in: "body"` marks a body-borne cursor, `page.path` names a view query's continuation, and `hasMore` without `next` marks a cursorless cut-off such as meeting notes' limit. The token connector keeps `integration_search`, `integration_get_page`, `integration_get_page_content`, `integration_get_data_source_schema`, `integration_query_data_source`, `integration_create_page`, and `integration_append_blocks` (which now also takes `checklist`); `integration_get_page_property`, `integration_get_database`, `integration_list_users`, `integration_get_self`, `integration_list_comments`, `integration_update_page_properties`, `integration_trash_page`, and `integration_add_comment` are removed in favor of the generic tools. Notion's OAuth token endpoints and multipart file sends are refused. Notion's reconciliation table is retired. `npm run providers:spec` accepts `options.versionHeader` for documents that carry their API version in a header parameter. See the provider auth migration guide.
- **Breaking:** `stripe()` now requires `auth`, which selects the implementation. `auth: { type: "oauth" }` connects Stripe's hosted MCP server exactly as before, OAuth only. `auth: { type: "apiKey" }` with `mode` (and optional `connectedAccount`) connects Connecta's own REST connector to `api.stripe.com` with an operator-managed secret or restricted key: `stripe_api_search` and `stripe_api_details` read a pinned Stripe API index, `stripe_api_read` and `stripe_api_write` check every call against that index before sending it, form-encode v1 bodies, send v2 bodies as JSON, send `Stripe-Version: 2026-09-30.endive` (the pinned index's version) on every v1 and v2 request whatever the account's default API version, so response shapes and accepted parameters follow it (check them with `stripe_api_details`), return `{ status, data, page? }` with optional `select`, and on every POST write send the caller's `idempotencyKey` or a generated one as `Idempotency-Key` and return it (DELETE sends none); `get_stripe_account_info` and `get_balance_summary` are named reads. A key whose prefix contradicts `mode` is refused before any request, and `connectedAccount` now works with an operator-managed key. Literal `headers` and hosted `credential` auth are removed; omitting `auth` is refused with the valid types. Providers gain the `"dual"` kind, `variants()` accepts a nested discriminant such as `["auth", "type"]`, the operator UI shows whether a provider connector uses hosted MCP or REST, and `npm run providers:spec` compiles pinned OpenAPI documents into operation indexes that `check:providers-generated` checks offline and `providers:check` compares with the live document. A POST write's key also reaches the caller when the response body is lost or the call deadline interrupts it: `write_outcome_unknown` now carries `uncertainCall.recovery` with the generated key, or a caller-supplied key of at most 128 characters (a longer caller key is still sent to Stripe but not echoed, since the caller already has it). See the provider auth migration guide.
- **Breaking:** `vercel()` now requires `auth`, which selects the implementation, and `surface` is removed. `auth: { type: "oauth" }` connects Vercel's hosted MCP server as before, OAuth only; it now also lists `filter_project_envs`, `get_project_env`, `create_project_env`, and `edit_project_env`, with the two value-returning reads reviewed as writes. `auth: { type: "token" }` with optional `teamId` and `baseUrl` connects Connecta's own REST connector to `api.vercel.com` with an operator-managed access token, complete on its own: `vercel_api_search` and `vercel_api_details` read Vercel's OpenAPI document pinned by content hash, `vercel_api_read` (GET plus reviewed read-only POSTs such as `POST /v2/observability/query`) and `vercel_api_write` check every call against that index before sending it, apply the default team to operations that accept one (`teamId: null` for the personal account), and return `{ status, data, page? }` with `until` or `cursor` pagination. Named tools are `list_teams`, the value-safe environment variable tools, `get_deployment_build_logs`, `get_runtime_logs` (bounded by `waitMs` and `maxRows`), and `vercel_api_upload` for octet-stream operations. Value safety follows a reviewed per-operation table derived from the pinned spec (`scripts/value-safety.mjs` flags every operation whose response may carry a credential or secret value; a test fails on any without a verdict): credential minting, Connect authorization, project transfer requests, decrypted environment values, Global Config items and tokens, a domain move-out, KMS signing, and domain transfer codes are refused; environment values, protection-bypass secrets, deploy hook URLs, drain and webhook headers, signing secrets, and destination URLs beyond their origin, external route and redirect destinations beyond their origin, the args and values of every header, cookie, and query rule (route transforms and conditions, firewall conditions), team invite codes, synced Global Config items, and URL credentials are redacted on every path; a key-name heuristic covers the rest; and secret-family failures carry fixed messages. The 0.29 ownership refusals, reconciliation tables, `vercel_api_get`, `vercel_api_mutate`, `verify_project_domain`, `remove_project_domain`, `delete_deployment`, and the no-op `defaultPageSize` option are removed. See the provider auth migration guide.

### Security

- **Breaking:** Every key connector (Stripe, Notion, Cloudflare, Vercel) now applies one reviewed value-safety mechanism: one detector over each pinned spec (the union of the former Cloudflare and Vercel detectors), one per-vendor table of `refuse`, `redact`, and `safe` verdicts, one redaction engine on every result, and one error policy. Stripe refuses operations that hand out a credential (ephemeral keys, Terminal connection tokens and onboarding links, v1 and v2 account links, login links, account, customer, and billing portal sessions, file link creation, Financial Connections session creation, and the meter event session), refuses Issuing `number` and `cvc` expansions on every Issuing path, and redacts client secrets, webhook and event destination signing secrets, Apps secret payloads, app-install authorization codes, Terminal Wi-Fi passwords, forwarded header values, and Issuing card numbers and CVCs; webhook, file link, and pre-signed import URLs keep only their origin. Resource rules keyed on Stripe's `object` apply these wherever an object appears (expansions, lists, events and their `previous_attributes`). Identity verification URLs are unchanged; a Checkout Session's URL is returned whole only for a provably guest payment session (no `customer`, `customer_account`, customer creation, or saved payment method options) and otherwise keeps only its origin. Notion withholds the signature parameters of pre-signed file URLs and refuses its OAuth endpoints through the table. Cloudflare's review grows by 259 operations, newly redacting Hyperdrive passwords, RealtimeKit storage credentials, transform-rule header values, dispatch binding values, and webhook destinations beyond their origin. Vercel replaces environment values with `"[redacted]"` instead of dropping them, and redacts audit-event invite codes, integration drain headers, and route header values. Where the former engines differed the stricter rule holds: a credential-named field loses its whole value, and every reviewed operation (or one whose request takes a credential-named field) withholds the vendor's error text unless its review keeps it. `providers:spec` (now run under tsx) checks every reviewed path against the pinned response schema. `RestVendor.valueSafety` is required and the `redact` hook is removed; Cloudflare's generated index no longer carries `secrets`. See the provider auth migration guide.

## 0.30.0 — 2026-10-09

Connecta 0.30.0 makes large results, sign-in and rich output dependable for agents, on both direct calls and programs. The six-tool surface from 0.29.0 stays. We measured the alternative, folding everything into `execute_code`, against it on Sonnet 5.5 and GPT-6-Luna (#765). The code-only surface scored lower and made a duplicate billable write, so it was not adopted.

Default `call_tool` and `call_destructive_tool` results now put their data in `content` and no longer send `structuredContent` or advertise `outputSchema`. Clients that prefer structured content, Claude Code among them, previously saw only a `{"format":"json"}` stub. Read the format from `_meta["dev.connecta/format"]`. For a truncated result, parse the first line of the text as a JSON notice. `resultMode: "value"` keeps the full structured envelope.

Programs no longer lose large data. A `connecta.call` result over the executor's inline cap is rebuilt from stash pages up to 1 MiB, and larger results come back as a handle for `connecta.result`. A program that returns more than 24,000 characters gets a pageable `resultId` in place of a truncated preview. If that run made a write, the notice says the write already ran. Paging checks the caller's connector grants on every page. Programs can forward images and other rich content with `connecta.emit(result)` or `result.content`, within the existing byte and block limits.

Downstream-OAuth handoff links use compact, opaque tokens that agents copy intact; links issued before the upgrade keep working until they expire. Auth failures on direct calls, program calls and catalog search now carry the sign-in link or operator instructions themselves, so agents no longer need a separate `authorize_connector` step. URL elicitation is unchanged.

Values submitted in JSON-Schema `writeOnly` argument fields are now treated like credentials. They are redacted from downstream result text, error text, program output and stored pages, with bounded work and memory. Values under 8 characters are replaced only where a structured field equals them, and prose containing them is withheld. Credential redaction of very large or deeply nested results no longer risks exhausting memory.

Custom `KVStorage` adapters must honor the new `expiresAtMs` option on `set` and `compareAndSet` and declare `capabilities: { absoluteExpiry: true }`. Construction rejects adapters without that declaration. The built-in memory, SQLite and D1 drivers already comply. Stash capacity charges now use storage time and hold until orphaned chunks expire, so a skewed or failing host can no longer over-admit stashes. The new maintained Infisical provider lets deployments manage projects, folders and secrets with machine-identity Universal Auth and no hand-written connector.

### Added

- Add a maintained Infisical REST provider for machine-identity Universal Auth, projects, folders, and secret reads and writes. Tokens stay in memory and refresh before expiry, lists omit values by default, writes omit values and expose pending approvals, and credential-free OpenAPI checks cover every endpoint. Value-free results, including imports and approvals, return only validated identifiers and omit comments, descriptions, free-form names, reminder notes, and arbitrary nested objects. Project slugs are withheld because Infisical can derive them from free-text project names. Write recovery echoes omit secret values, secret comments, and folder descriptions without changing dispatched arguments. Comments are available only from explicit value reads. `metadataOmitted` reports withheld or unavailable metadata. This protects against careless human data entry on an honest server; adversarial encodings by a malicious server are out of scope. Known, accepted residual risk: environment slugs are returned as required routing identifiers. Infisical's UI derives them from environment names by default, so secrets entered in those names can appear in returned slugs. Operators must not put secrets in environment names or slugs. Secrets placed in identifiers or key names are out of scope. Submitted-value matching and request-secret registration are removed, preserving later program arguments and repeated writes with the same value. Rejected tokens never automatically resend writes; reconcile before an explicit retry. Existing `clientId`/`clientSecret` credentials work when the connector id is preserved. Core uncertainty and retry envelopes omit nested and composed `writeOnly` fields, withhold argument echoes when sensitivity cannot be resolved, and mark partial or withheld echoes with `argsRedacted: true`. Retry using the original arguments. Guarded base-URL validation refuses invalid configuration without quoting its value.
- Add an eval-only code arm, explicit route/outcome grading, offline baseline regrading and a paired A/B report with a pre-registered correctness and write-safety decision rule. Both agent runners assert the selected tool list; Claude also supports Haiku 5.5.
- Forward MCP rich content from programs with `connecta.emit(result)` or `result.content`, preserving native blocks and metadata within the existing paging and emission limits. Snapshot retained native blocks within byte, node, and depth limits before paging can yield so later connector mutations cannot change their content or bypass emission limits. Page oversized structured data before inspecting native presentation, and refuse cyclic or over-budget presentation without retaining it.

### Changed

- Auth failures on direct calls, program calls, and catalog search/describe now include the authorization URL or operator credential instructions that `authorize_connector` returns. Each call or program run reuses one handoff per connector, without forcing reauthorization. Programs can read typed recovery through `error.data` as well as `error.details`; URL elicitation is unchanged.
- Separate the human product overview from agent task documentation. Route endpoint operation, deployment, integration, and repository maintenance through an agent index, preserve technical contracts and existing section links, and move the operator UI contract into its own guide.

### Fixed

- Read Vercel's complete public MCP inventory from its linked category references, with bounded credential-free fetching and explicit unavailable findings for incomplete documentation.
  
  Reconcile category URLs discovered across the entire index with published counts and category tool headings before comparing drift. Unrecognized formatting reports unavailable instead of silently omitting tools, and unused unrelated reference definitions do not block the inventory.
  
  Resolve relative category destinations before requiring a count on each category link, exclude CommonMark code examples, and require the tool's known category to reconcile before reporting a removal. Disappearing categories require review, while unrelated count prose does not block the check.
- **Breaking:** Book each result stash reservation once with a finite deadline of booking time
  plus a 30-second write budget plus the chunk TTL, normally 15 minutes. Stop the
  write loop on timeout and return no paging ID. Absolute chunk and ledger expiry
  prevents late or ambiguous writes from extending that bound. Custom KVStorage
  adapters must honor the new `expiresAtMs` option on set and compareAndSet and
  declare `capabilities: { absoluteExpiry: true }`; construction rejects legacy
  adapters without that explicit opt-in. Rejected write responses retain the
  original reservation because their dispatched operation may commit later.
  Settlement and cleanup shorten or remove charges when possible; after failure
  or exhausted retries, capacity may be over-held until the booked deadline.
  Bound each cleanup/release or settlement path to 15 seconds, including storage
  I/O, and abandon further work when its budget expires so stalled operations
  cannot hang the caller after the write timeout.
  Remove durable completion receipts and their recovery path.
  State-file import and `migrate-state` report database failures with fixed
  step descriptions, preventing SQLite trigger errors from printing imported
  values (#726).
- Serve identical eval code-arm usage guidance through text, structured content, resource aliases and guest skills. Require clean matching runtime and task/harness provenance before evaluating the registered A/B decision; explicit mismatch diagnostics mark decisions NON-COMPARABLE.
- Require strict per-trial model, CLI, task and deadline provenance before the eval A/B decision. Count timeout, interruption and runner errors as failures regardless of cached status, report failure kinds per arm, and derive native code-arm skill manifests from the exact served guide bytes.
- Clarify the cross-connector join eval to select the highest-MRR customer with an open bug, and accept value-mode retained-result notices in the result-paging grader while preserving same-ID paging and single-fetch checks.
- **Breaking:** Keep default direct-call data and truncation previews visible in clients that prefer structured content. Successful `call_tool` and `call_destructive_tool` results with `resultMode` omitted or set to `"mcp"` now omit `structuredContent`, including its former `format` and paging fields. These tools also stop advertising `outputSchema`.
  
  Migrate clients to read result data from `content` and format from `_meta["dev.connecta/format"]` instead of `structuredContent.format`. For truncated default-mode results, parse the first line of the content text as a JSON notice to read `resultId`, `nextOffset`, and `nextAction`, then page with `connecta.result`. Clients that need a structured envelope can request `resultMode: "value"` and keep reading `structuredContent.format` and the paging notice in `structuredContent.data`. Remove assumptions that either direct-call tool advertises an `outputSchema`; use content handling or the value-mode envelope instead. Value-mode and error envelopes retain their complete JSON mirrors.
- Require storage-side proof of expiry before pruning stash capacity charges, so an ahead caller clock cannot admit another stash while charged chunks remain readable.
- Make stash charge deadline tests deterministic under runner load across memory, SQLite, and D1.
- Page oversized call results inside programs through the existing result stash. Reconstruct bounded values across executors and return pageable handles for larger results, keeping completed writes successful and avoiding duplicate downstream calls. Preserve U+FEFF at result and page starts in program reconstruction and direct paging. Report unpageable oversized raw text containing unpaired UTF-16 surrogates without silently replacing its code units.
- Issue compact downstream-OAuth handoff URLs with opaque, unpadded base64url tokens so agents can copy them intact. Preserve exact signature verification, all identity and lifetime checks, and pre-upgrade links until their original expiry. Authorization guidance now tells agents to copy the URL unchanged and request a fresh link when it is invalid or expired.
- Stash oversized execute_code returns behind a pageable resultId, preserving the full redacted value without repeating completed writes. Share direct-call expiry, authority checks, page caps, and capacity limits; keep bounded truncation when paging is unavailable. Skill and catalog reads retain their grant dependencies through subsequent return stashes, including caught resolution failures and recovery metadata. Local guides follow connector visibility under exact-tool grants; downstream skills and resources retain whole-connector enforcement. Write warnings reflect only writes completed during the current run.
- Count Claude eval runner cleanup after successful conversation completion as a normal exit in paired comparisons.
  Accept numeric 143 or signal SIGTERM only after successful completion and a harness SIGTERM sent before any observed child exit.

### Security

- Redact submitted `writeOnly` argument values, including property names inside private objects and their encoded forms, from downstream results, errors, resource reads, connector usage guides, downstream skill files, program returns, logs, and emits before they reach agents, guest programs, or result paging storage. JSON results stay valid, with matching numbers and booleans replaced by a placeholder string, and nested JSON strings are decoded and checked. Short private values redact only equal structured fields and withhold prose that contains them, so identifiers and approval state remain; empty strings are exempt. Matching costs amortized constant work per scanned character regardless of how many values are registered, plus one budgeted confirmation per length where a long value's prefix appears; the matcher's memory, including at most 16 Ki runs of waiting confirmations per scanned text, is bounded across every credential and private value, and text that needs more work or runs is withheld. Redaction walks results iteratively and copies only what changes, so an oversized or deeply nested downstream result can no longer exhaust the heap or stack before paging, and one bounded work budget per redaction withholds only the affected field.

## 0.29.0 — 2026-10-08

Connecta 0.29.0 adopts the MCP 2026-07-28 request envelope, binding client capabilities and client identity to each request. `server/discover` advertises the extensions served and private cache hints. Connecta-owned access, pool and deadline refusals return JSON-RPC errors; admission codes move to `-33001` and `-33002`. Modern clients must preserve the protocol-version and declared argument headers. `tools.listChanged` is false, and `subscriptions/listen` remains unsupported.

The tool list is six: `execute_code`, `call_tool`, `call_destructive_tool`, `search_tools`, `authorize_connector` and `skills`. `get_result` is removed; programs page retained direct-call results with `connecta.result(id, options)`. `resume_execution` remains removed, with no paused programs to resume. Guest calls return `{ data, format: "json" | "text" }`, programs report host-call counts, and `connecta.emit` delivers media without requiring `await`. All six tools advertise output schemas.

One fail-closed classifier decides `read` or `write`, with exact deployment overrides ahead of provider review and downstream annotations. Per-tool approval exemptions are gone. Root and named pools independently default to `read-only`; `trusted` pools allow program writes and annotate `execute_code` as a write. Approval belongs to the MCP host. Trust widens no connector or identity grant. Dispatched writes are never automatically replayed, and unknown outcomes require reconciliation.

Errors distinguish host authentication, downstream OAuth and provider permissions. Routing, argument and recoverable authentication failures carry a repair `nextAction`; other failures retain typed retry or reconciliation guidance. Argument refusals include bounded schema repair details. Discovery returns one flat page with catalog failures before tools, ranks exact tool names and addresses first, and reports endpoint-scoped service absences without substituting lookalikes. Program discovery defaults to JSON Schema; compact schemas are labeled as text.

Humans authenticate through Clerk or Cloudflare Access. Access requires trusted direct Worker context; Node uses Clerk. Machines use stored `cta_` tokens, and the generic static bearer adapter is retired. Downstream OAuth starts through an identity-checked, single-use `/connect/<id>` page. Capable hosts receive MRTR URL elicitation; other hosts receive a connection handoff. Public HTTPS deployments default to self-hosted CIMD where the authorization server supports it, with DCR fallback and issuer-bound static clients available. Disconnect removes local authorization and attempts revocation once when the saved server advertises it. State is one grant record per connector and owner, plus one expiring flow record per consent.

Direct calls relay downstream `input_required` through connecta's sealed state, bound to the principal, pool, target and original arguments. Only declared form and URL input capabilities are forwarded. Programs receive direct-call repair guidance instead. A consumed continuation cannot be resent; continuation failures are not retryable. The Skills extension serves connecta guides, connector guides and opted-in downstream skills through one caller-scoped registry, shared with `skills` and `connecta.skill()`. Upward resource reads remain skill-only.

Downstream clients reuse SDK negotiation verdicts and complete SQL-backed catalog caches. Host-computed identity, credential and pool partitions bound sharing; downstream cache hints cannot widen it. Programs read advertised downstream resources with `connecta.read("resource://<connectorId>/<encodedUri>")`. URI template matching uses bounded forward scans and refuses ambiguous matches, authority changes and unsafe paths before dispatch.

Persistent storage is one SQL key-value store with D1 on Workers and SQLite on Node. Workers KV, the JSON file store and optional compare-and-set paths are removed. Result-stash bounds now apply across processes or isolates sharing the store. One configuration schema supplies types, validation and defaults; unknown keys and invalid values fail construction. `describeConfig()` supplies a secret-free snapshot for the operator UI and doctor.

Maintained providers use `defineProvider` and folders containing implementation, `SKILL.md`, drift evidence and tests; exports and check inventories are generated. Hosted MCP implementations are reviewed presets. Notion, Vercel and Cloudflare default to hosted MCP with explicit REST complements. The GitHub provider combines hosted tools and a REST complement through a GitHub App, supporting organization and repository scopes together with repository-narrowed installation tokens. It acts as the App; repository creation and forks are absent, and workflow-file writes are off by default. Provider drift checks run locally, on provider pull requests and weekly, reporting findings without filing issues. Google Workspace providers retain domain-wide delegation, including draft-only Gmail and Slides comments.

The operator UI is rebuilt on React, Radix and Tailwind with hashed immutable assets on both runtimes. It shows caller-scoped configuration, catalogs, access and activity; capability changes remain in deployment code. Activity records the real package version independently of display `serverInfo`, validated client name and version, call classification and result size, without payloads. Shipped executors carry lifecycle brands; custom sandboxes explicitly accept cleanup responsibility through `customExecutor(executor, { lifecycle: "self-managed" })`.

The built-in artifacts feature, package subpath, pages, scheduled refresh and agent tools are removed. A leftover `artifacts:` or `artifactOrigin` option throws `ConfigError`. Existing artifact data is ignored and untouched. Deployments without the built-in feature need no artifact migration; dedicated downstream publishing services remain ordinary connectors.

Agent evals now use the 0.29 tools and guest API with correctness grading for destination, evidence and final answers. Sonnet 5.5 and GPT-6-Luna baselines and their measured failures are recorded in `eval/baselines/notes-0.29.md`. Runner limitations are explicit N/A outcomes. These diagnostic trials do not establish a model ranking or native CLI URL-elicitation support.

Security fixes harden Clerk audience binding and downstream OAuth completion binding. Credential redaction and payload-free operator records cover shared request boundaries. GitHub grants bind to repository IDs, catalog sharing respects host auth partitions, and resource URI validation is tightened. OAuth token requests refuse redirects, and refresh coordination preserves one-time dispatch across cancellation and grant resets.

Contributors use oxfmt through `npm run format`; `npm run format:check` joins the verification gates. Generated files, fixtures, baseline data and released changelog history retain their existing serialization. Deployments need no formatting migration.

Before upgrading an existing deployment, back up its state and database, preserve the credential-encryption key and identity namespaces, and prepare the replacement configuration and imports. Delete `discovery.persistCatalog` and `discovery.staleCatalogSeconds`. Replace the old registry freshness policy with `discovery.catalogMinTtlSeconds` and `discovery.catalogMaxTtlSeconds`, defaulting to 0 and 86400; `catalogTtlSeconds` remains the 300-second fallback when a downstream omits TTL hints. Explicit zero hints disable reuse. Delete `execute.approval`, `Connector.approval`, `execute.resumableWrites` and `execute.pausedRunTtlSeconds`. Set root `trust` and each `pools.<name>.trust` deliberately; named pools do not inherit root trust. Remove artifacts configuration, the `@zackbart/connecta/artifacts` import, artifact bindings and refresh jobs. Replace legacy `credentials` with `vault`, move root branding into `operatorUi({ branding })`, and replace boolean or object `accessTokens` configuration with `accessTokens(storage)`. Fix rejected options before starting the new version.

Move persistent storage before reopening traffic. On Node 22.13 or later, stop the old server and run `connecta migrate-state <state.json> <connecta.sqlite>` once, then use `sqliteStorage` and `sqliteActivityStore` from `@zackbart/connecta/sqlite`. Replace `CONNECTA_STATE_FILE` and `CONNECTA_ACTIVITY_FILE` with `CONNECTA_DATABASE`; the old JSONL activity log is not imported. Workers use `d1Storage` and `d1ActivityStore` from `@zackbart/connecta/d1`, replacing copied KV/D1 adapters. Existing `connecta_kv` and `tool_call_activity` tables remain readable; the example uses `CONNECTA_DB` for both. `fileStorage` is no longer exported from `/node`, and custom stores must implement `list` and `compareAndSet`. Deployments using `memoryStorage()` can ignore the persistent-store conversion.

For Workers KV, use the Worker example's `scripts/copy-kv-to-d1.mjs` or `copyKvToD1` from `/d1` under maintenance. Back up values with expiration metadata and D1, stop background writers, and drain requests, callbacks and refreshes. Wait at least 60 seconds or the longest KV cache TTL after the last write, and require stable listing/hash passes. Copy before switching to D1, resolve invalid entries and conflicts, and verify exact value hashes and absolute expiries. Preserve the existing vault key. Keep maintenance through startup and credential checks, then mark the source live with `--mark-live` or `markKvToD1Live` before reopening traffic. Later copies refuse stale KV state. Keep backups until the upgrade is verified. OAuth layout migration runs automatically on each owner's first grant read; issuer-stamped grants carry over, pending links and pre-issuer-binding grants need Connect again. Rolling back after that migration requires consent again.

Replace `@zackbart/connecta/auth/bearer`, `bearerToken` and `assertedPrincipal` with `accessTokens(storage)`. Provision a separate stored token per machine or represented human, update grants to its metadata ID and `access_token` actor, then rotate clients to `Authorization: Bearer cta_…` and remove the static secret and `X-Connecta-Principal`. Keep exact principal namespaces and IDs when preserving personal state; existing unrevoked `cta_` tokens survive the storage copy. Worker machines also need Access service credentials at the edge. Protect `/connect/*` and `/oauth/callback/*` with the intended Worker Access application. Clerk deployments enable `aud_claim_enabled`, reconnect using the advertised endpoint URL as `resource`, and verify refresh. Custom auth adapters replace `final` and `finalRefusals` with synchronous credential recognition; consolidate Access wrappers that depended on refusal fallthrough.

Replace upstream `DynamicWorkerExecutor` construction with `workerExecutor({ loader: env.LOADER })` from `@zackbart/connecta/worker`, keeping the optional `@cloudflare/codemode` peer. Wrap custom executors with `customExecutor(..., { lifecycle: "self-managed" })` and implement termination and cleanup. Existing `quickJsExecutor()` configurations need no change. Public provider import names survive the folder move. Existing Notion integration workflows select `surface: "api"` and rename REST tools to `integration_*`; Vercel and Cloudflare users migrate removed operations to live hosted schemas and configure retained REST complements under separate connector IDs. Follow `documentation/provider-migration-0.29.md`. Update client workflows to the flat discovery page and `{ data, format }` guest results, page direct results through `connecta.result`, and remove calls to `get_result` or `resume_execution`.

Start the upgraded deployment under maintenance and run `connecta doctor` with its required machine and edge credentials. Doctor checks health, SDK protocol negotiation, the exact current six-tool set and an actual executor program, and reports the negotiated revision and package version. With the UI enabled, `doctor --config` prints the caller-scoped secret-free snapshot instead of running diagnostics. Check existing OAuth and vault credentials, intended identity and pool grants, token revocation and activity, reissue pending connection links, then reopen traffic. UI, provider and contributor changes require no additional migration for deployments that do not use them. These notes apply whenever a deployment chooses to upgrade; the release includes no owner deployment cutover.

### Added

- Add seven Google Slides comment tools: `list_comments`, `create_comment`, `create_comment_reply`, `update_comment_thread`, `update_comment_post`, `delete_comment`, and `delete_comment_reply` (#696). Reads include authors, replies and anchors, with revision/content-bound cursors and raw thread paging. Comment mutations are writes; trusted pools may run them in programs, and the host controls approval. The raw batch hatch accepts comment requests and preserves reply ids ahead of text under its result budget. Oversized direct write results can be paged with program `connecta.result` on trusted endpoints. Read-only endpoints return an inline truncation notice and preview without a write stash. Results distinguish batch acceptance from comment save confirmation; a comment write without `ALL_SAVED` reports `commentUpdateState` and instructs callers to re-read instead of repeating it.
- **`Connector.classification`: connectors report facts, the registry
  classifies** ([#705](https://github.com/zackbart/connecta/issues/705)). A
  connector may carry a reviewed `ToolClassification` as the readonly
  `classification` field. `remoteMcp({ classify })` and maintained providers set
  it to a deep-frozen copy, and their `listTools` now returns the downstream's
  listing unclassified. The registry validates the field when it first reads a
  connector, rejects it beside `staticTools`, and keeps request-local classified entries built from intake-redacted listing facts.
  The SQL-backed SDK cache stores complete intake-redacted facts without registry
  classification verdicts, and each request classifies them into fresh objects. It also observes catalog drift for such connectors itself, and
  ignores their `catalogDrift()`. A decorator that filters, copies, or annotates a
  listing, or mutates tools it listed or was handed, cannot turn a reviewed write
  into a read. Wrappers keep the review only by forwarding the field:
  `{ ...connector }`, `Object.assign`, and `Object.create` do; a forwarding class
  that omits it serves an unreviewed connector, whose downstream annotations fail
  closed when absent. Exact deployment-level overrides
  ([#706](https://github.com/zackbart/connecta/issues/706)) apply ahead of review
  and downstream annotations, regardless of wrapping.

  Request-scoped catalogs own their definitions and serve deep copies to
  discovery and invocation. Each connector dispatch also receives a fresh deep
  copy of its definition. Mutating a dispatched definition or a discovery
  result cannot change later discovery, schema validation, or write accounting
  within the same program.
- Add a GitHub provider with mixed org and repository scopes through a GitHub App, owner-routed and repository-narrowed installation tokens, exact hosted-tool allowlisting, scope discovery, confined search, release writes, and workflow-file writes disabled unless explicitly configured. Add request-local Bearer authentication and an opt-in classification allowlist that hides unlisted tools.
- `copyKvToD1(kv, db, { source, cursor, overwriteFamilies, maxKeys, verify })`
  on `@zackbart/connecta/d1` copies a 0.28 Workers KV deployment's state into D1
  during a maintenance window, preserving OAuth grants, vault credentials,
  `cta_` tokens, and absolute expiries. It skips oversized UTF-8 strings/rows,
  bounds buffered bytes, and reports invalid/conflict/verification counts by
  family only. Resume tokens require the same source id and an atomic claim;
  error labels use class identity. Overwrite requires an explicit family list.
  `markKvToD1Live` seals the source in D1 before traffic reopens, refusing later
  copies unless explicitly overridden. The Worker runbook backs up and drains
  writers, waits for stable KV, copies and verifies before deployment, checks
  existing credentials under maintenance, then reopens traffic (#709).
- **Google Docs connection.** `@zackbart/connecta/providers/docs` exports
  `docs(id, options)` with the same Workspace options as `gmail()`, plus
  `DOCS_SCOPES` (exactly `documents`) and `DOCS_API_BASE_URL`
  ([#681](https://github.com/zackbart/connecta/issues/681)). Six hand-written
  tools: `get_document` (every tab, or one, rendered as markdown-ish text —
  headings, lists, links, tables as pipe rows, footnotes, and every inline chip
  by what it shows, a dropdown's selected value included — capped by
  `maxChars` with an explicit marker, with `title`, `revisionId`, on
  `withIndexes` the UTF-16 start and end index of every paragraph, table, and
  table of contents, paged by cursor in 64 KiB pages so a default read always
  fits the 256 KiB `execute_code` bridge, and a per-tab `notRendered` naming headers, footers,
  floating images, unmarked suggestions, or unknown elements the text leaves
  out; `raw: true` returns Google's resource instead, up to 4 MB),
  `create_document` (title and an optional body; a body that fails after the
  document exists names its id instead of inviting a duplicate), `append_text`
  and `insert_text` (additive), `replace_all_text` (string or RE2, by tab,
  reporting the count), and `batch_update_document`, a raw
  `documents.batchUpdate` passthrough annotated as destructive and classified as a write, takes 1–100
  requests of known generally available kinds (contents unvalidated), returns
  Google's replies within the shared result budget (projected to ids and
  counts, then cut to a counted prefix, still saying the batch applied), and
  requires `requiredRevisionId`. Every other edit takes it optionally, and a
  write naming one is revision-guarded, so a stale revision fails `conflict`
  on Google's own reason code. Failures are classified by how far the request
  got, from the shared client's outcome facts: a 4xx refusal passes through
  as mapped and applied nothing; an edit sent with no answer back, answered
  with a 5xx (whatever reason it carries), or redirected says its outcome is
  unknown, non-retryably, because no Docs write is safe to send twice; only a
  2xx whose reply broke off, overflowed, or would not parse says the edit was
  applied; and a create that may have left a document behind never invites a
  second one. Ids Google sends back are copied only if a tool could take them
  as input again, and otherwise dropped whole and named in `dropped`; titles
  are clamped; and every result passes one final size check, which a read
  answers with its way out and a write with a small acknowledgment that it
  applied. There is no search or
  list tool: finding a document is Drive's job, and `documents` cannot list. A
  404 stays `connector_call_failed`, because Google answers it for an id that
  is unknown and for one not shared with the caller alike. Setup, including
  the Admin console scope, is documented on `docs()`; drift is checked against
  the Docs Discovery document.

  Trusted pools permit program writes; read-only pools use `call_destructive_tool`.
  The MCP host controls approval.
- **Draft-only Gmail connection.** `@zackbart/connecta/providers/gmail`
  exports `gmail(id, { purpose, serviceAccount, subject, title?,
  instructions?, callAdmission?, maxResultBytes?, baseUrl? })`, plus
  `GMAIL_SCOPES` and `GMAIL_API_BASE_URL`. Eight hand-written tools:
  `search_threads` (Gmail search syntax, cursor-paged, each thread summarized),
  `get_thread`, `get_message` (the message's own body — never an attached or
  forwarded email's — decoded from its charset, HTML converted only when no
  text part exists, fetched from the attachments endpoint when Gmail stored it
  apart, reported as `bodyFormat: "unavailable"` rather than empty when too
  large to read, capped by `maxBodyChars` with an explicit marker, and
  metadata only for attachments, which include unnamed inline images and any
  other part that is not body text), `list_labels`, `list_drafts`,
  `get_draft`, `create_draft`
  (To/Cc/Bcc, RFC 2047-encoded headers, an optional HTML alternative, and
  `replyToMessageId`, which sets the thread, `In-Reply-To`, `References`, a
  `Re:` subject, and every recipient of the replied message's Reply-To or
  From, parsed as an RFC 5322 address list), and `update_draft` (replaces the
  body; keeps From, To, Cc, Bcc, Reply-To, Subject, the thread, and the reply
  headers unless restated, and no other header; refuses, unchanged, a draft
  with attachments, inline images, or anything else Gmail's whole-message
  update would delete, and one nested deeper than it inspects). Every result
  is built to stay under 192 KiB of JSON, so it reaches a program through
  `execute_code`'s 256 KiB bridge as well as `call_tool` — the whole result,
  wrapper and cursor included, measured as sent rather than estimated:
  `get_thread` and `list_labels` page by cursor when a thread or label set is
  larger, every string field is bounded, an identifier far past any Gmail id
  is dropped rather than cut and the drop is said — `omittedIds` names the
  field, `labelIdsOmitted`, `labelsOmitted`, and `attachmentsOmitted` count
  what a list left out — a saved draft whose id Gmail returned unusably still
  reads `saved: true` with a note pointing to `list_drafts`, a body past
  the limit ends with a marker at any `maxBodyChars`, and an untouched
  `raw: true` message past it is refused with the way forward. Every cursor is
  bound to the tool and arguments that issued it, and a thread or label page
  resumes by the identity of what came before: a message or label added or
  removed before that point answers `conflict` rather than repeating or
  skipping one. There is no send, delete, or label tool and no raw
  hatch; `gmail.compose` technically permits sending, and the tool surface is
  what forbids it. `create_draft` is an additive write and `update_draft` a
  destructive one. Both classify as writes; trusted pools permit them in programs,
  and the host controls approval. The transport is confined beneath `users/me`, so the
  token's subject is the only mailbox a request can reach. Setup — Cloud
  project, API, service account with no IAM roles, JSON key (and the
  `iam.disableServiceAccountKeyCreation` override some organizations need), and
  the Admin console's domain-wide delegation entry with exactly
  `gmail.readonly` and `gmail.compose` — is documented on `gmail()` itself.
- **Google Drive connection.** `@zackbart/connecta/providers/drive` exports
  `drive(id, options)` with the same Workspace delegation options, plus
  `DRIVE_SCOPES` (exactly `https://www.googleapis.com/auth/drive`) and
  `DRIVE_API_BASE_URL`. Seventeen hand-written tools, every one reaching shared
  drives as well as My Drive. Reads: `search_files` (Drive query syntax, trash
  left out unless asked, `user`/`drive`/`allDrives`/`domain` corpora, Drive's
  own `incompleteSearch` surfaced), `list_folder_items`, `get_file`,
  `get_file_content` (Docs exported as Markdown, Sheets as CSV of the first
  sheet only, Slides as text, text files read by range and cut at `maxChars`
  code points, never inside a character, binaries as base64 when the encoded
  file fits the result and never past 1 MiB, and anything else — a larger
  binary, a drawing, a form, a folder, a shortcut — as `format: "unavailable"`
  with a note rather than an empty success; the caps hold on the bytes the
  download returns, never on the size metadata reported, so a file that grew,
  shrank, or emptied between the two reads is still read right — a download
  is read only one byte past its cap and the rest of the stream cancelled
  unread, even from a server that ignores the range, and a range answered
  `416` with `Content-Range: bytes */0` is a verified empty file — and Drive's
  10 MB export limit is named from Google's own reason code),
  `list_permissions`, and `list_shared_drives`. Every read is built to stay
  under `maxBytes` of JSON, envelope and cursor included: 192 KiB by default,
  which a program inside `execute_code` always receives, from 64 KiB to 4 MiB
  on request, above the default for a direct `call_tool` only. A final guard
  around every tool refuses any result past that bound rather than returning
  it; a write it stops has applied, and says to re-read rather than repeat. A listing that would outgrow it stops early with a
  cursor that resumes at the first row left out, and fails `conflict` rather
  than skip or repeat a row if that Drive page has changed since — the cursor
  carries fingerprints of Drive's raw ids for that page, in order, and of the
  last one returned. A cursor is never issued that could not be accepted back:
  a Drive page token too long to carry fails, saying so.
  Every cursor is bound to its tool and the arguments that decide its rows,
  and refused elsewhere. Content is cut with a marker naming the bound that
  cut it. Names are cut at 2 KiB in listings and content results and 32 KiB in
  `get_file`, descriptions at 64 KiB, other strings Drive does not bound at
  1 KiB, and owners and parents at ten; identifiers are never cut, and one that
  is malformed is left out. Every such field is named in the result's
  `truncatedFields`.
  Additive writes:
  `create_folder` and `restore_file`. Destructive writes: `create_file` (text
  or base64 content as one multipart upload, or an empty file; `convertTo`
  imports it as a Google Doc, Sheet, or Slides file) and `copy_file`, because
  a new file takes its folder's sharing and so discloses its content to
  everyone a shared destination reaches. These classify as writes, as do `update_file_content`,
  `update_file` (rename, description), `move_file` (a move changes inherited
  sharing), `trash_file`, `share_file` (user, group, domain, or anyone with
  the link, up to writer or organizer, emailing no one unless
  `sendNotificationEmail`), `update_permission`, and `delete_permission`.
  A create, copy, or share that may have landed — sent with no answer,
  answered with a redirect it never follows, answered 5xx (a rate-limit reason
  on a 5xx included), or accepted with a reply that broke — is never
  retryable and names the read to check before repeating it, since a repeat
  makes a second one. Only a write Google answered 2xx is ever said to have
  applied. Writes that set fixed values (`update_file_content`, `update_file`,
  `trash_file`, `restore_file`, `update_permission`) are sent as idempotent, so
  a 5xx to them stays a retryable outage.
  There is no permanent delete,
  no empty-trash, no ownership transfer, and no raw hatch. A 404 says the file
  may be missing or hidden from this account, because Drive does not say
  which. Setup — the Google Drive API and the one scope on the delegation
  entry — is documented on `drive()` itself.

  Trusted pools permit program writes; read-only pools use `call_destructive_tool`.
  The MCP host controls approval.
- **Google Sheets connection** ([#682](https://github.com/zackbart/connecta/issues/682)).
  `@zackbart/connecta/providers/sheets` exports `sheets(id, options)` with the
  same Workspace options as `gmail()`, plus `SHEETS_SCOPES` and
  `SHEETS_API_BASE_URL`. Nine hand-written tools: `get_spreadsheet` (title,
  sheets with ids and grid sizes, named ranges as A1 with the sheet title
  always quoted, never cell values; `raw: true` for Google's untouched
  metadata) and `get_values` (one to twenty A1 ranges through
  `values:batchGet`, value and date render options, paged by whole rows under
  `maxCells` and `maxBytes` — never more, an oversized row is refused — with
  the default byte budget sized to what `execute_code` can receive and at most
  4 MiB for a direct `call_tool` read, which the result stash can still page,
  and a cursor bound to the call's spreadsheet, ranges, and render options
  that only ever continues the caller's own ranges; cells over 5,000 characters cut with a marker, and
  `maxCellChars` up to 50,000 to read one whole) are read-only;
  `create_spreadsheet`, `add_sheet`, and `append_values` (pinned to
  `INSERT_ROWS`, so nothing below the table is overwritten) are additive
  writes; `update_values`, `batch_update_values`, `clear_values`, and
  `batch_update_spreadsheet` — Google's own `batchUpdate` requests, passed
  through untouched and classified as a write, its replies cut to their kind,
  ids, and counts when too large to deliver — are destructive. Writes take a
  required `RAW` or `USER_ENTERED` and at most 50,000 cells per call. Value
  updates and clears of fixed ranges are idempotent, so a 5xx stays
  retryable; an append or create whose outcome is unknown says what to read
  before repeating it — the table, or a Drive search for the title. A 404
  never claims absence, since a spreadsheet is a Drive file that may simply not
  be shared with the caller. Listing and finding spreadsheets is Drive's job.
  The one scope, `https://www.googleapis.com/auth/spreadsheets`, and its setup
  are documented on `sheets()`.

  Trusted pools permit program writes; read-only pools use `call_destructive_tool`.
  The MCP host controls approval.
- **Google Forms connection.** `@zackbart/connecta/providers/forms` exports
  `forms(id, options)`, taking the same Workspace options as `gmail()`, plus
  `FORMS_SCOPES` and `FORMS_API_BASE_URL`. Six hand-written tools: `get_form`
  (title, description, quiz and publish state, `revisionId`, and every item
  with the question ids answers are keyed by — one per grid row — their types,
  options, and required flags; long descriptions and option lists cut with
  explicit markers; `raw: true` for Google's whole Form), `list_responses`
  (cursor-paged, an optional exclusive `submittedAfter` instant, each answer
  labeled with its question's title in form order, with any quiz grade and
  grader feedback, answers and feedback over 2,000 characters cut) and
  `get_response` (one whole, with file ids, quiz grades, and feedback text and
  links; `questionIds` narrows it), `create_form` (title, Drive file name,
  optionally unpublished — all Google accepts at creation), `update_form_info`
  (replaces the title or description), and `batch_update_form` (Google's own
  batchUpdate requests, each exactly one of its six kinds, all or none, under a
  required `requiredRevisionId` so an edit never lands on a form someone
  changed since it was read; a stale revision fails `conflict`). Every result
  stays inside 192 KiB, under `execute_code`'s 256 KiB host-result bridge,
  measured whole, cursor included: a response page ends early and continues
  after the last response it returned, only while Google's page still holds
  the same responses in the same order (otherwise `conflict`), every
  projected text is bounded in bytes as well as characters and cut without
  splitting a surrogate pair, a large form pages its items under a cursor
  bound to its revision — continuing inside a grid too large for one page, so
  every question id is reachable — a response too large to read whole names the answers
  it left out in `omittedQuestionIds`, `raw: true` refuses a form too large
  for one result, and a batch reply too large to return whole drops question
  ids, then everything but counts, marked `truncated` and still reported as
  applied. `create_form` is additive; the other two writes are
  destructive. A write Google may have applied — no answer, a 5xx or redirect after it
  arrived, or a reply that broke — is reported as not retryable (no Forms
  write is sent as idempotent), and a create says to look in Drive before
  creating again. There is no list, delete, share, publish, or watch tool: Drive
  lists forms, and this connection requests no Drive scope. A form is a Drive
  file, so a 404 is reported as unknown-or-not-visible, never as absence.
  Setup, with exactly `forms.body` and `forms.responses.readonly` for the
  domain-wide delegation entry, is documented on `forms()` itself.
- **Google Workspace domain-wide delegation, shared by every Workspace
  provider.** `serviceAccount` is `{ clientEmail, privateKey, clientId? }` or
  the downloaded JSON key's text, from deployment secrets rather than the vault,
  because one key serves every Workspace connector; anything but a complete,
  exactly-encoded PKCS#8 RSA key of at least 2048 bits throws at construction,
  and no key ever appears in
  a message. `subject` is a function from the authenticated
  `AuthenticatedIdentity` to a Workspace address — sync or async, for a
  directory lookup, with the call's abort signal — or one fixed address for
  shared or scheduled use. The function is never called for an open
  deployment's anonymous requests or a call no request admitted; those, and an
  `undefined` answer, fail `auth_required` before any request leaves.
  Arguments, headers, and programs cannot choose the subject. The RS256
  JWT-bearer assertion is signed with Web Crypto, so it runs unchanged on Node
  and Workers with no new dependency. Access tokens are cached in memory only —
  never in storage — per service account, key, subject, and scope set,
  replaced a minute before expiry, and bounded at 512. Concurrent callers share
  one mint through plain outcomes and a deadline, never another request's
  signal, so a cancelled owner sends a waiting caller in another Worker request
  to mint for itself. A 401 forgets only the token it rejected and replays the
  request once, so a streamed request body is refused up front. A write that
  names the revision it was made against passes `{ revisionGuarded: true }`,
  and a stale revision — FAILED_PRECONDITION or ABORTED on HTTP 400 or 409 —
  then arrives as `conflict` with fixed words to re-read and retry, unless
  Google names a more specific reason — a disabled API, a quota, a missing
  scope, or a precise permission refusal — which always decides first; otherwise
  a refused precondition is reported neutrally in Google's own words. A
  product can read Google's reason codes for any mapped failure — sanitized
  tokens only, never its prose — and `exportSizeLimitExceeded`,
  `domainPolicy`, and `insufficientFilePermissions`/`forbidden` refusals
  name themselves precisely. A download or export can pass `{ maxBytes }` to
  read only a prefix: the body is streamed, the rest is cancelled unread, and
  the result says whether it was `truncated`, with its HTTP status and
  `Content-Range`, so an empty file's 416 arrives as an empty result. A write
  is never told to retry when it may have landed: one Google accepted whose
  reply broke off or overflowed, one answered with a redirect, one sent with
  no answer at all, and one Google answered with any 5xx — whatever reason it
  named — fail as non-retryable with words saying to re-read its target first,
  the verdict core's `write_outcome_unknown` gives a trusted-pool program write.
  Only a 429, or a 4xx naming a quota, is a rate limit for a write. A read
  stays retryable, as does a write the provider marks `{ idempotent: true }`.
  An error status is a refusal even when its body cannot be read. A product
  can ask how far any failed request got: before sending, awaiting a
  response, reading an accepted reply, redirected, a server error on a write,
  or refused. Google's
  refusals map to what fixes them: `unauthorized_client`
  names the client ID and the exact scopes to authorize, `invalid_grant` names an
  unknown or suspended user, a deleted key, or clock skew, and a disabled API or
  a missing scope says so.
- **Google Slides connection.** `@zackbart/connecta/providers/slides` exports
  `slides(id, options)` with the same Workspace delegation options as `gmail()`,
  plus `SLIDES_SCOPES` and `SLIDES_API_BASE_URL`. It requests exactly
  `https://www.googleapis.com/auth/presentations`. Fifteen hand-written
  tools, seven of them for comments (below). Of the other eight, four are
  reads: `get_presentation` (title, page size, `revisionId`, a
  layout preview, and each slide's text in reading order — top to bottom,
  then left to right, rotated and nested groups composed — with table cells,
  alt text, linked charts' spreadsheet ids, speaker notes, and empty
  placeholders' ids for filling a new slide, under a field mask that leaves
  styles behind, capped per slide), `get_page` (any slide, layout, master,
  notes page, or the notes master by objectId: every element in reading order with its group and
  placeholder type, index, and parent — what `placeholderIdMappings` needs —
  and text continued across pages), `list_layouts` (masters, each followed by
  its layouts), and `get_slide_thumbnail` (the short-lived link and size,
  never the image). `create_presentation` and `create_slide` are additive
  writes; `replace_all_text` (literal, case-sensitive by default, several
  replacements in one atomic batch, optionally at a required revision) and
  `batch_update_presentation` (1 to 100 raw Slides requests, each refused
  locally unless it is one known Request kind, always at a required
  `revisionId`, its replies bounded — every id at every depth kept whole,
  large fields named in `cut`, overflow counted, and the write reported as
  applied) are annotated as destructive and classified as writes. Every write result is size-checked too: copied
  ids and revisions are whole or flagged, never cut, and a result that still
  cannot be delivered after Google's 2xx is refused with "applied — do not
  repeat it; re-read". A write refused because the deck changed since its
  revision is a `conflict`, and a create whose outcome is unknown says what to
  look for before creating again.
  Every read result is built under the shared Workspace result budget, so it
  is deliverable inside a program and directly alike, and nothing it cannot
  carry is lost: cut text carries the `get_page` cursor that continues it
  character by character, a crowded slide names the cursor for the elements
  not shown, the layout preview continues in `list_layouts`, and `raw: true`
  pages Slides' own JSON, sending an element too large for one result in
  chunks that concatenate and parse. Every cursor is bound to the deck, page,
  mode, and the revision it was read at — or, for a viewer Slides gives no
  revision, a SHA-256 of the exact content its paging depends on — so a deck that
  changed between pages is a `conflict` to restart, never a skipped or
  repeated slide. Slides cannot list decks, and the guide says that is
  Drive's job. A 404 is reported as unknown-or-not-visible, because a deck is
  a Drive file. Setup is documented on `slides()`.

  Trusted pools permit program writes; read-only pools use `call_destructive_tool`.
  The MCP host controls approval.
- **Google Discovery drift checks.** `npm run providers:check -- --provider
  gmail` reads Gmail's credential-free Discovery document and digests the nine
  methods the tools call like any other touched endpoint, and also reports a
  touched method that stops accepting the provider's delegated scopes. A
  manifest with `"format": "google-discovery"` and a `scopes` list is all a
  further Workspace product needs.
- `Connecta.describeConfig()` returns a secret-free snapshot of the running
  configuration — limits with their `default`/`config` source, auth providers,
  identity rules, pools, modules (with the activity store's kind and
  retention), the storage adapter's kind, branding, and each
  connector's source, endpoint, auth mode, credential slot labels, call
  admission, and static tools — for the operator UI and `connecta doctor`.
  `Connector.describe()` reports a connector's own facts and is implemented by
  `remoteMcp()`, `api()`, and every provider. Every URL
  either reports keeps origin and path only (a root-relative favicon, its path),
  and a URL of any scheme but http(s) is omitted.
  `defineConfig((env) => …)` declares a deployment's configuration as a
  function of its environment (#705).
- Evaluate hosted Google Workspace and Planning Center capabilities while retaining delegated/PAT API providers, and report public provider contract drift on provider pull requests and weekly without blocking the check gate.
- `@zackbart/connecta/d1` exports `d1Storage(db)` and
  `d1ActivityStore(db, { retentionDays })`; `@zackbart/connecta/sqlite`
  (Node-only, on the built-in `node:sqlite`) exports `openSqlite(path)`,
  `sqliteStorage(db | path)`, `sqliteActivityStore(db | path, { retentionDays })`,
  and `importStateFile(db, statePath)`. Both drivers share one SQL store; each
  creates its tables on first use and reads a 0.28 `connecta_kv` or
  `tool_call_activity` table as is, adding activity columns it lacks. Activity
  writes prune a bounded batch past the retention window, 90 days by default, so
  no cron is needed. `connecta migrate-state <state.json> <connecta.sqlite>`
  copies a 0.28 `fileStorage` state file into SQLite once, keeping any key the
  database already holds. Every storage key is built in `src/storage/keys.ts`,
  which lists each key family's scope, version, codec, and TTL (#705).
- Relay downstream form and URL input requests on direct MCP calls using encrypted, signed, single-use state bound to the principal, pool, target, and original arguments. Gate elicitation by the host's declared capabilities, bound rounds and payloads, and keep program input requests unsupported with direct-call guidance.

  Refuse private-state echoes before publishing prompts, results, or catalogs, and prevent OAuth refresh or redirects from resending write continuations.
- Ask MCP 2026-07-28 hosts with URL elicitation support to connect a service when a call needs authentication. Authenticate retries with a deployment-held key and bind them to the principal, endpoint, connector, tool, arguments or code, round, and expiry. Decline and cancel stop without dispatch. Writes elicit only for Connecta-owned credential resolution failures before connector invocation. Programs also stop recovery after any write-classified handler was entered; each retry checks its own round. Raw fetches and custom transports cannot establish retry eligibility. These failures require reconciliation before retrying and retain manual connection guidance. Reads may re-run after dispatch only when classified from a catalog accepted within its TTL. The host records every entered call's classification and freshness; stale-fallback entries block program recovery. Accept rechecks every entered read before restarting any call and refuses changed classifications or digests with `auth_replay_refused` and reconciliation guidance. Normal stale-fallback calls retain their existing behavior. Other hosts receive the existing recovery envelope with a connection link.
- Programs can read downstream MCP resources with `connecta.read("resource://<connectorId>/<encodeURIComponent(downstreamUri)>")`. Reads require a whole-connector grant, share host-call and connector admission limits, and redact credential echoes before reaching the guest or agent.
- Serve usage, connector guides and opted-in downstream skills through one caller-scoped registry. Advertise the Skills extension and skill-only resources, with private cache hints, five-entry skill pages and preserved downstream digests. Both the skills meta-tool and connecta.skill read the same documents. Connector guide bodies gain Agent Skills frontmatter; connector:<id> remains a one-release lookup alias. Sent credential echoes pass through the existing agent redaction boundary, including binary supporting files.

  Downstream Skills listing and file reads bypass the SDK response cache while sharing request-scoped auth with ordinary resource reads. Negotiation reuse includes the Skills opt-in.
- Record the build-time package version independently of display serverInfo on every activity event. Persist package and validated client facts in SQL history, migrate old tables with a nullable column, and expose them read-only at /ui/api/activity and in Activity row details. Older calls without request IDs remain separate rows. Doctor uses and reports the same generated package version.
- Add the typed operator UI contract and read-only `/ui/api/config` endpoint with a caller-scoped config snapshot, classified live tools, catalog age, payload-free last-call facts, and effective grants, pools, trust tiers, and permissions. `connecta doctor --config` prints the same secret-free snapshot as JSON.
- Add operator pages for deployment health, connectors, tool catalogs, access, request activity, and configuration on the typed, viewer-scoped contract. Preserve factory option presence so omitted token and transport options are marked as defaults.

### Changed

- **Breaking:** **`defineProvider()` and `remoteMcp({ classify })`**
  ([#705](https://github.com/zackbart/connecta/issues/705)). The root entry
  exports `defineProvider()`, the one shape for a maintained provider: name,
  title, kind, maintained skill, optional reviewed classification, and a
  synchronous `create`. It validates the options every provider shares, renders
  the usage guide with deployment instructions appended, and exposes its
  `definition` on the factory. It imports neither transport, so `api()`
  providers built with it gain no MCP or Effect graph. `remoteMcp()` accepts
  `classify: { tools: { name: "read" | "write" | "destructive" | { verdict,
  reason?, schemaDigest? } } }`, validated at construction. It fails closed,
  and catalog drift is reported against it. Linear is the first provider
  converted. Its tool names, verdicts, titles, descriptions, credential slot,
  guides, and drift counts match 0.28 (`test/linear-snapshot.test.ts`). The one
  change is stricter: a reviewed Linear create such as `create_issue_label`
  now stays a write even when the downstream annotates it `readOnlyHint: true`.
  `linear()` reports a blank purpose as `linear("<id>") requires a non-empty
  purpose`, and rejects a blank `title`, a non-string `instructions`, and an
  unknown `authScope` at construction. `LINEAR_VETTED_CATALOG` is deprecated in
  favor of `linear.definition.classify`.
- **Reviewed hosted writes stay writes**
  ([#705](https://github.com/zackbart/connecta/issues/705)). The Basecamp,
  Cloudflare, Mixpanel, Notion, RevenueCat, Stripe, and Vercel providers now
  apply the same rule as Linear: a tool their release reviewed as a write stays
  a write when the downstream annotates it `readOnlyHint: true`. Before, such a
  create was served as a read and ran unapproved. Their reads, destructive
  tools, unlisted tools, and drift counts are unchanged.
- Contributors: CI runs Chromium only for relevant PR paths and always on `main` and publish, with a versioned browser cache and bounded installation retries; local `check` still runs the full suite (#705).
- Validate Clerk OAuth audiences on `/mcp` and pool endpoints for both JWT
  and opaque tokens. Enable Clerk's `aud_claim_enabled` setting and request the
  endpoint's canonical URL as `resource`. Omitted or empty `allowedOAuthClientIds`
  requires bound tokens; an explicit list admits unbound tokens from dedicated
  clients only. Clerk browser session tokens authenticate operator routes only.
  Rejections log fixed reason codes, and the MCP `401` metadata challenge is
  unchanged.
- Reject direct upstream `DynamicWorkerExecutor` construction, including
  subclasses, before creating runtime resources. The error names the required
  `/worker` import and configuration migration; custom executors remain
  supported (#704).
- Require a non-enumerable, versioned lifecycle brand on executors before
  creating runtime resources. `/worker` and `/quickjs` carry the brand across
  package copies and bundles; unbranded executors fail with all migration
  options. Custom sandboxes opt in with
  `customExecutor(myExecutor, { lifecycle: "self-managed" })` (#704).
- Replace the contributor ethos with principles, decision history, and test-backed
  invariant and MCP coverage records. Evidence comes from passing cases in the
  full Node run, so fixtures, non-registering calls, and runtime skips cannot
  certify coverage. Deferred MCP features remain declined for 0.29.0 (#705).
- Upgrade `@modelcontextprotocol/client` and `@modelcontextprotocol/server` to 2.3.1. The SDK binds stored credentials to their issuing authorization server and propagates token-save failures. Resource transport redirects remain confined to the same origin; credential-bearing OAuth token requests refuse every redirect. Connecta overrides the server SDK's 4 MiB request-body default on both protocol legs, preserving `listen()`'s `maxBodyBytes` and the Workers platform bound. The SDK owns the closed-transport legacy-handshake race, removing connecta's workaround for typescript-sdk#2864. Teardown regressions cover workerd rejection handling.
- **A 2026-07-28 request must carry `MCP-Protocol-Version`.** The 2026-07-28
  transport requires the header on every POST and has the server reject a
  request without it, so an intermediary routing on the header and the server
  executing the body cannot disagree; server 2.0.0 served such a request
  anyway. A client breaks here only if it puts the
  `io.modelcontextprotocol/protocolVersion` claim in the request's `_meta`,
  sends `Mcp-Method`, and omits `MCP-Protocol-Version` — a hand-rolled modern
  client, or a proxy that strips the header. It must send the header with the
  same value as the claim. Defaulting the header for it is not open to
  connecta: the spec's allowance to assume `2025-03-26` covers only clients
  older than 2025-06-18, which send no 2026-07-28 claim and are still served
  on the legacy leg.
- **A JSON-RPC batch holds at most 100 messages.** The cap is the server
  SDK's, not the protocol's: batching left the protocol in 2025-06-18, which
  sets no size for the 2025-03-26 clients that may still send one. Server 2.1.0
  answers a longer batch `400` with `-32600` and dispatches none of it; the cap
  is a constant with no option, and connecta keeps it rather than reimplement
  the SDK's body handling. A client that batches more must split the batch.
- **Breaking:** `api()`, `remoteMcp()`, every maintained provider, `operatorUi()`,
  `accessTokens()`, `activityHistory()`, `d1ActivityStore()`, and
  `sqliteActivityStore()` refuse an unknown
  option at construction, naming its path — `api("crm").maxResultByte`,
  `operatorUi().branding.theme.accentColor` — instead of accepting and ignoring
  it. A discriminated option with a missing or unrecognized discriminant —
  `remoteMcp()`'s `auth.type`, a provider's `auth.type` or `surface` — throws
  with the valid values instead of constructing with no authentication.
  Configuration and factory options are read once, by property descriptor, into
  the plain copy core resolves: a getter or setter on a configuration object or
  array refuses to construct and is never run, and no Proxy trap is invoked
  beyond inspection. An array or class instance where an options object belongs
  (`remoteMcp([...])`, `callAdmission: []`) throws with its path, and every
  string map (static `headers`, `authorizationParams`, `tokenRequestHeaders`)
  must hold string values. An `api()` tool is checked in place and passed
  through as given, so a class-instance tool keeps its prototype handler and
  private fields; a tool without a handler function refuses to construct. Pool names and `classification` map keys such as `__proto__` and
  `constructor` are ordinary entries (#705).

  Provider definitions declare a closed `options` shape with `optionsOf<T>()`.
  `defineProvider()` and the remaining providers use one descriptor-validation
  path and stamp the maintained name onto `describe().source.provider`. The root
  exports the option-shape combinators and `PROVIDER_COMMON` for provider authors.
  `remoteMcp()` accepts `classify`; its review is still validated by the shared
  classification validator and applied only by the registry. Custom connectors
  remain opaque, preserving `Connector.classification` (#705).
- Depend on `effect` through `^4.0.0` instead of exactly `4.0.0`, so a
  deployment that also uses Effect resolves one copy. The root still imports
  only the stable `effect` module (#705).
- **Breaking:** Validate `ConnectaConfig` against one schema that also produces its TypeScript
  type and every default, under one policy: a wrong value refuses to construct,
  naming its path. `execute.*` limits, `discovery.*`, `calls.maxResultBytes`, and
  a connector's own `maxResultBytes` used to warn and fall back to a default;
  they now throw. `connectors`, `auth`, `storage`, `logger`, `publicUrl`,
  `deploymentInfo`, and `serverInfo` are checked by shape too (`storage` must
  implement all five `KVStorage` methods, the same refusal #722 added, now
  reported by the schema);
  `serverInfo.websiteUrl` and a `remoteMcp()` `url` must be http(s). An explicitly
  `undefined` optional value counts as omitted at any depth, and a misspelled
  pool option is reported as `ConnectaConfig.pools.<name>.<key>` with the other
  unknown options (#705).
- **Breaking:** Both deployment shapes keep their configuration in `src/connecta.config.ts`
  and start it from an entry under 30 lines; optional modules are type-checked
  code switched on by the environment instead of commented blocks. The Node
  template turns Clerk on with both `CLERK_PUBLISHABLE_KEY` and
  `CLERK_SECRET_KEY` (one alone refuses to start), the vault with
  `CONNECTA_CREDENTIAL_KEY`, and activity with `CONNECTA_ACTIVITY=on`, all in its one `CONNECTA_DATABASE` SQLite file;
  it always serves `cta_` access tokens and depends on `@clerk/backend`. The
  Worker example's vault follows the `CREDENTIAL_ENCRYPTION_KEY` secret, and
  activity follows the `CONNECTA_ACTIVITY`
  var (`"on"`), in `CONNECTA_DB`. Activity in both shapes keeps 90 days
  (`retentionDays`), pruned on write (#705).
- Contributors add changelog fragments in `.changes/`; release authors assemble
  them with a hand-written narrative using `npm run changelog:assemble`.
  Vitest runs every suite on Node and excludes `*.node.test.ts` from Workers,
  with each Node-only reason recorded in the file instead of shared suite lists (#705).
- Convert the eight hosted MCP implementations to reviewed `defineProvider()` presets. Preserve authentication, endpoint choices, tool classifications, schema digests, results, and API defaults. Add usage prerequisites and pool-trust guidance. Hosted factories now reject blank titles and malformed common options at construction. Remove the internal `withVettedCatalog` helper; public `*_VETTED_CATALOG` exports remain deprecated aliases of each provider definition's classification.
- Contributors get `npm run check:fast`, a partial inner loop that runs the
  static checks concurrently with Vitest suites related to the branch's changes
  and the always-on package guards; `npm run check` remains the gate. Pull
  requests audit dependencies when root or nested npm manifests, lockfiles,
  shrinkwraps, or configuration change; a nightly workflow and publishing still run `npm audit`. The Chromium
  install retry waits for a leftover apt process instead of failing on its lock,
  and repository skills for providers, spec features, releases, and CI triage
  live in `.claude/skills/` (#705).
- Give all maintained providers their own folders and generate provider exports, build registrations, package smoke fixtures, conventions, and the README inventory. Preserve provider metadata, guides, registry classifications, public import names, and reviewed bundle caps. Standardize construction errors and report public-contract parser failures per provider, including an explicit manual review record for Breeze.
- **Breaking:** Make hosted MCP the default for Notion, Vercel and Cloudflare, and remove duplicate named REST operations. `surface: "api"` now selects a documented REST complement. Configure complements under distinct connector ids with their own credentials; hosted OAuth never falls back to an integration token or replays a write. Notion retains every internal-integration capability under explicit `integration_*` names because hosted user OAuth is not equivalent, including headless content writes, full REST pagination and exact JSON blocks. Vercel retains value-safe environment tools and verified deletion/domain gaps; deployment promotion moves to hosted `request_promote`. Cloudflare retains read-only-program reads, byte/header-compatible uploads and legacy Global API Key and R2 jurisdiction mutations; `execute` remains a write. Existing Notion bot workflows must select `surface: "api"` and migrate names to `integration_*`; Cloudflare writes move to hosted `execute` while REST reads can keep their explicit API connector. See `documentation/provider-migration-0.29.md`.
- **Breaking:** The result stash's byte and entry bounds are booked in one ledger record in
  storage by compare-and-set, so they bound the deployment rather than each
  isolate or process. Every chunk expires by its charge's deadline, concurrent
  stashes retry a lost swap instead of refusing, and a stash write that fails
  releases its charge once it has deleted what it may have written. `engines.node` is `>=22.13.0`, the first
  Node 22 with `node:sqlite` unflagged (#705).
- **Breaking:** Classify tools once per request-scoped catalog entry, with exact deployment overrides ahead of provider review and downstream annotations. Add read-only and trusted pool tiers, defaulting to read-only, and annotate execute_code as a write on trusted endpoints. Remove connector and execute approval exemptions while preserving write budgets and unknown-outcome accounting. Deployments must explicitly enable trusted pools for program writes.
- **Breaking:** Discovery returns one flat `{ catalogErrors, tools, total, offset, limit, hasMore }` page from both `search_tools` and `connecta.search`, replacing top-level connector groups. Exact tool names and canonical addresses rank before connector identities, then partial matches. Exact connector ID or title queries browse that connector's tools even when individual descriptions mention its identity. Unknown connector scopes and recognized absent services return an explicit endpoint-scoped absence instead of lookalikes. Catalog credential and permission failures appear before tools with recovery instructions and fixed messages derived only from error codes and connector IDs. Program search and describe default to JSON Schema values; compact schemas and TypeScript signatures are labeled `schemaFormat: "text"`.
- **Breaking:** Make call errors actionable with agent-only schema keys, enum values, bounds, received types, validated examples and known conditional requirements. List only the current endpoint's configured connectors on address failures. Distinguish host authentication (`host_auth_required`), downstream OAuth (`downstream_oauth_required`) and provider permission (`provider_permission_denied`) recovery. A dispatched write timeout returns `write_outcome_unknown`, never invites an automatic retry, and echoes bounded arguments only to its caller.

  Decide retryability from HTTP status, registered OAuth codes, typed SDK errors and runtime network facts, never prose (#700). Untyped errors whose text mentions timeout, 429, 502, 503, 504, rate limits, temporary failures or cross-request cancellation are now generic non-retryable failures; typed and structured transport failures retain their verdicts. A 400 registration refusal saying "temporarily unavailable" is non-retryable; 429/502/503/504 refusals remain retryable regardless of body or URL wording. An SDK `RequestTimeout` is a timeout regardless of message wording. An OAuth token endpoint HTTP 403 is now `provider_permission_denied`, keeps the stored grant, and does not start consent. Drop downstream `ProtocolError.data` on errors rethrown by connecta. Operator records remain payload-free (INV-6).

  Preserve complete error envelopes in MCP structured content and agent-readable text in every direct-call result mode. Maintained API providers distinguish permission refusals from invalid credentials, including Workspace delegation and insufficient scopes, with provider-specific recovery guidance.
- **Breaking:** Complete the JavaScript guest API with `connecta.result(id, options)` and `connecta.skill(name)`, support object-form calls, and remove the `get_result` meta-tool. Guest calls now return `{ data, format: "json" | "text" }`; direct results also declare their format. Every program reports host-call counts, and guest failures use `program_error` with source locations and fixed repair hints. Uncaught host errors retain their type through executor-owned Error identities and host outcome channels. Programs and direct calls share configurable deadlines and report operation, stage, elapsed time, and effective deadline. Unawaited emission delivers MCP media content; emitted text shares the program result cap. All six meta-tools advertise output schemas. The shared discovery and doctor tool-name set excludes `get_result`, retaining negotiated doctor checks. Spec coverage records tool calls with both address headers and output schemas.

  Result paging binds stashes to the admitted identity, endpoint, origin, connector, and tool, and rechecks current grants, pool membership, and trust before returning data. Legacy unbound stashes are unavailable after upgrade. Truncated direct writes on read-only pools return inline notices and bounded previews without storing results or advertising unavailable paging. Refresh refusals retain write accounting, including uncertain outcomes.

  Worker guest modules cannot resolve runner modules through dynamic imports or builtin module loaders. A private runner module captures its references before guest module evaluation, and the adapter refuses splices containing more than one expression before loading. Worker typed failure details stay in a per-run host map; the runner retains only random failure IDs by Error identity, and unknown IDs attach no host details. The Worker codec reads only own binary-envelope properties, and completion captures safe array iteration even without a guest prelude. QuickJS checks interrupt and deadline facts before safely describing rejections without guest getters, serialization hooks, or Proxy traps, including interruptions during private diagnostic initialization. Images require a supported MIME type and canonical base64 before collection. Catalog search advertises the shared flat schema; eval programs and graders use typed data and result paging.

  Worker startup refuses upstream binary codec changes that would bypass own-property checks. Required-field validation messages retain ordinary JavaScript guidance. Bundle baselines record Acorn for the Worker import router and single-expression validation; the parser remains outside the root import graph.
- Teach the guest global, positional calls, discovery envelopes, JSON and text results, partial failures, and terminal host-call budgets in a shorter usage guide. Route single known reads and writes directly. Check every JavaScript example on QuickJS and Workers, and keep the tool's API notation aligned with the shipped guest declaration.
- **Breaking:** Use SDK Client.listTools aggregation and a SQL-backed ResponseCacheStore for complete, intake-redacted remote MCP catalogs. Honor bounded downstream ttlMs and public/private scope within host-computed auth partitions; request tokens and personal auth remain private even under public hints. Partition private entries by admitted principal and pool even with shared auth, preserve original fetch age, and refuse invalid header declarations before SDK logging. Replace the registry's memory/stale/persist cache with request-local reads. Remove discovery.persistCatalog and discovery.staleCatalogSeconds; add catalogMinTtlSeconds and catalogMaxTtlSeconds (defaults 0 and 86400). catalogTtlSeconds remains the legacy fallback. Retired registry catalogs are ignored. Transient first-page tool listing failures may use complete SQL-backed facts in the same auth partition for five minutes after expiry. Expiry provenance survives classification; stale fallback and zero-TTL classifications cannot authorize post-entry auth recovery.
- Default downstream OAuth to per-connector client metadata documents on public HTTPS deployments, retain DCR fallback, support issuer-bound static remote MCP clients, and report the selected registration path. Basecamp no longer requires an external metadata document.

  Validate callback state and issuer before interpreting authorization errors, then atomically consume the verified consent and discard its PKCE verifier. Error and code callbacks share one claim; Continue starts a new consent after an error.

  On Disconnect, remove local authorization first and attempt issuer-bound RFC 7009 revocation once when advertised. Failed revocation reports `oauth_revocation_failed` without provider text or credentials.

  Register raw confidential client IDs and secrets before token and revocation dispatch, including form-encoded Basic credentials, so downstream echoes remain redacted after refresh.
- Cache downstream protocol verdicts for five minutes within the connector, credential generation, admitted identity and pool. Modern verdicts skip discovery on later requests. Legacy verdicts skip the probe while retaining a fresh initialize handshake. Automatic negotiation retries a probe HTTP 5xx with a fresh legacy transport.
- **Breaking:** Support Clerk and Cloudflare Access for inbound human authentication, with Access limited to trusted direct Worker context. Machines use stored `cta_` tokens. Remove `/auth/bearer`, `bearerToken`, and request-selected `assertedPrincipal` identities. Install `accessTokens(storage)`, provision a token per machine or human owner, update actor-id grants, rotate clients, and delete old secrets. Access service credentials satisfy the edge only and need a `cta_` token inside connecta. Replace custom auth `final`/`finalRefusals` with synchronous `recognizesCredential`. Select 401 challenges from the provider that actually serves protected-resource metadata, include Clerk scopes, and remove the Clerk authorization-server metadata proxy. See the exact migration steps in `documentation/auth.md`.
- **Breaking:** **Downstream OAuth state is one grant record per owner and one flow record per
  consent.** Each OAuth connector's owner has one `oauth:grant` record (epoch,
  the latest consent's state digest, and one authorization server's client,
  tokens, and discovery, sealed as one body with the vault), and each consent
  has an `oauth:flow:<sha256(state)>` record expiring with its link. Every grant
  write is a compare-and-set against the record it read, and Restart and
  Disconnect replace the epoch in one, so the epoch namespaces, cleanup lineage
  (`oauth:generation`, `oauth:cleanup:`, `oauth:cleanup-at:`), grace sweeps, and
  flow-entry grant retirement are gone. A grant holds one server: saving
  discovery, a client, or tokens for another replaces it. The refresh
  coordinator stores an accepted rotation before releasing anyone and hands
  later readers that result; the 503 "previous credentials commit" answer is
  gone. The first read of each owner's grant migrates the 0.28 layout once and
  deletes it: issuer-stamped client, tokens, and discovery carry over (sealed
  values reopen under their old keys); a disconnected connector stays
  disconnected; grants from v0.8.1 and earlier and pending consents do not, so
  reissue pending Connect links after upgrading. Rolling back needs consent
  again. A programmatic `finishAuth` names its consent by the callback's
  `state`; one that names no pending consent is refused before anything is sent
  (#707).
- **Breaking:** Bind modern MCP client capabilities and identity to request-local meta-tool context; record only allowlisted ASCII client name/version facts in activity, including SQLite and D1 storage. Client names are bounded to 64 characters and versions to 32; invalid values are absent at recording, storage write/read, and operator UI boundaries. Advertise the served extension map and private discovery cache hints, declare direct-call address headers, and make doctor negotiate through the SDK and report its revision using the exported META_TOOL_NAMES set. Connecta-owned 403, pool 404, and deadline 504 refusals now return JSON-RPC error bodies with unknown request IDs omitted. Admission codes change from -31001/-31002 to -33001/-33002; deadline, pool, and access refusal codes are -33003/-33004/-33005.
- Test operator pages with typed visual fixtures and real-server sign-in, OAuth connect, and credential save/test flows. Generate and compare screenshot baselines on Linux Chromium, with a CI workflow for snapshot updates.
- Rebuild the operator shell on React, Radix and Tailwind v4 with an Inter token layer, light/dark sidebar, accessible dialogs, tabs, tables and a ⌘K command palette. Serve hashed immutable assets on Node and Workers with same-origin script CSP and generate the asset manifest before build and test. Clerk pages admit its validated loader origin and the exact Cloudflare CAPTCHA host, with Clerk image and worker permissions. Apply common HTML security headers to status and error pages, including browser 404s (#708).
- Use signed-in Claude Code and Codex CLI logins for agent evals, default to Sonnet 5.5 and GPT-6-Luna, and activate the merged resource-read task.
  Grade record facts together across prose, lists and tables, reject conflicting record facts, and require structured absent-service answers backed by genuine discovery.
- Adopt oxfmt for repository formatting. Contributors should run `npm run format` before committing; `format:check` runs in the fast and full CI checks.

### Fixed

- **Breaking:** Sanitize connector failures at shared request boundaries (#695). Transport, parser and unexpected handler failures expose checked failure facts and fixed descriptions instead of downstream-derived causes or nested errors. Agent-facing downstream refusals retain their classification and pass through request credential redaction. Callers that inspected error causes must use typed details instead.
- **Breaking:** Make logs, status and activity payload-free (INV-6, #695, #716). Failure records contain checked typed facts instead of messages, stacks or raw downstream error text. `ActivityEventInput.errorCode` is a closed union, and call-failure logs replace `message` with those facts. Status text and tool names follow the same disclosure checks. Downstream body reads use UTF-8 byte decoding, and catalog drift timestamps are validated before disclosure.
- Return fixed OAuth registration and discovery failure descriptions with checked origin, status, error code and step facts (#695). Google delegated-token failures use the same rule. Downstream response text does not enter these diagnostics; classification and retryability remain intact.
- **The test gate fails for behavior, not for load.** On a busy machine —
  several `npm run check` runs at once, or a crowded CI runner — suites failed
  with default workers that passed alone, which teaches a rerun-until-green
  habit that hides real regressions
  ([#692](https://github.com/zackbart/connecta/issues/692)). Request
  lifetimes, probe deadlines, refresh claims, and the QuickJS runtime's own
  wall deadline are now tested on a fake clock that moves only when a test
  advances it, each pinned a tick either side of its boundary. A QuickJS pool
  run that outlives its deadline may end at the child's own report or at the
  parent's termination after its fixed grace, and pool cases accept either.
  QuickJS suites not about the guest CPU budget run under a generous one,
  because QuickJS charges that budget by wall clock and a loaded host billed
  its own contention to the guest; the heap-cap case allocates a bounded
  amount, so only an enforced cap fails it, and the event-loop checks derive
  their bound from the guest budget. Real subprocesses, local workerd I/O,
  whole-tree walks, and worst-case payload sweeps keep hang guards sized for a
  loaded host instead of vitest's 5s default. Nothing that ships changes.
- **Breaking:** Bind downstream OAuth completion to the initiating user for personal and
  shared connectors. Return connecta `/connect` links to agents and operator
  actions; keep status reads passive.
- Drop downstream tools whose names contain C0, DEL, or C1 control characters at fresh and cached catalog intake. Report only the dropped count in connector drift and keep space and non-ASCII names callable with withheld operator records.

  Reject control characters in configured static tool names at construction, before startup logs, with a path error that omits the tool name.
- Keep Clerk SDK upstream error text and workerd native body-reader diagnostics out of operator output. Read all Clerk SDK responses as bytes, route SDK diagnostics through checked failure records, and preserve browser handshake and JWT authentication. Verify response-wrapper fidelity on Node and Workers.

  The bundled gate client has Connecta-owned declarations for user lookup. The optional Clerk peer accepts compatible 3.x releases independently of the generator's exact internal SDK dependency.
- Record Clerk authentication and admission denials with checked fixed reason codes. Exclude provider user IDs, email addresses, and email domains from denial logs, including email lookup failures. Add denial canaries for Clerk and Cloudflare Access across logs, activity, and status.
- Make explicit Authorization headers decisive across inbound auth providers and protected routes. Normalize the case-insensitive Bearer scheme with one shared parser, reject malformed and unsupported headers with a 401 challenge, and exclude ambient cookies, Clerk browser handshake credentials, and Access context. Preserve explicit-header 401 challenges on OAuth starts and callbacks. Keep cookie-only human authentication and stored machine-token ownership.
- Record undeclared, denied, and throwing pool grants with checked fixed reason codes. Keep identity-provider text out of operator logs and status, while preserving typed activity actors. Cover Clerk OAuth and Access UUID/email pool refusals on Node and Workers. Preserve the operator shell sign-in and CSP contracts after rebasing.
- Keep downstream public catalog hints within host-computed credential and pool partitions. Request tokens and personal auth always use private cache entries, and OAuth credential changes fence cache reuse even within one epoch. Validate remote resource reads against complete, partitioned advertised resources and URI templates before dispatch; refuse unmatched URIs and encoded traversal with a fixed typed failure. Add a completed SDK catalog refresh hook with previous and new digests for drift-event integration.
- Keep downstream catalog notifications active for the connection after a successful resource read or listing. Give temporary remote connector instances separate cache lifetimes within the same request. Bind SDK cache I/O and cleanup to each serialized listing's cancellation and generation, let later listings publish a fresh redacted catalog after invalidation, and stop cancelled storage waits from blocking the next listing.
- Preserve Cloudflare R2 bucket storage-class updates through the REST complement with a validated cf-r2-storage-class header, without requiring jurisdiction for ordinary buckets.
- **One completed OAuth MCP call no longer aborts its siblings.** A shared
  downstream transport and OAuth provider retained the first call's deadline
  signal, which ends even on success. Subsequent calls and pending parallel
  calls could therefore fail with "The operation was aborted" well before
  their deadlines. The connection now owns that signal; each call keeps its
  own SDK cancellation. A cancelled handshake waiter leaves other waiters
  alone, and the last cancelled waiter still abandons the connection and its
  refresh (#704).
- Preserve downstream tool definitions in the complete SQL-backed SDK catalog cache. Output-schema validation, `Mcp-Param-*` header mirroring, and refusal of tools requiring task-based execution use those definitions on warm reads as well as after a same-request listing. Registry manifests v2/v3 are retired and refreshed rather than reused (#704).
- **Tool catalog changes are no longer advertised.** Modern `server/discover`
  and legacy `initialize` report `tools.listChanged: false`, because a fresh
  server per request cannot publish those notifications. Modern
  `subscriptions/listen` requests receive HTTP 404 with JSON-RPC `-32601`
  (Method not found), without acquiring a request-admission permit or opening
  an SSE stream. Authentication and SDK protocol/header validation still run.
  Legacy listens remain unsupported (#704).
- End `execute_code` at the first host call beyond its budget with one typed
  `budget_exceeded` error, even when the program catches and ignores failures.
  The host suspends the refusing bridge call, closes further host access, and
  releases the sandbox lease. The failure reports payload-free attempted,
  admitted, succeeded, and failed host-call counts (#704).
- Require consent again for historical OAuth credentials without consistent issuer stamps. The one-shot legacy migration carries only issuer-bound grants and does not adopt unstamped credentials under newly discovered metadata.
- Keep each OAuth grant bound to one issuer by construction. Flow entry binds the current epoch; reads, writes and consent completion remain fenced to that epoch, so superseded flows cannot change a newer grant or return its consent URL. On the first grant read, the one-shot layout-2 migration preserves consistently issuer-stamped credentials, rejects unstamped or inconsistent credentials, and discards pending consents.
- Sanitize OAuth token-endpoint failures before they reach the SDK or its console diagnostics. Failures retain the HTTP status, registered OAuth error code and `Retry-After`, with fixed descriptions instead of downstream response text. Invalid code-exchange responses receive the same treatment, and migrated grants retain their issuer stamps.
- Retry accepted OAuth refresh rotations through bounded grant-commit attempts without sending another refresh request. Exhausted commits require re-consent; waiter deadlines remain retryable `unavailable` failures. Failed credential writes return fixed text without storage error causes.
- **A token endpoint cannot stamp its own issuer.** A refresh answer carrying
  `issuer` had that field kept when connecta persisted a rotation for a
  cancelled caller with no issuer to stamp. Only the client binds a grant, so
  the field is dropped, as the SDK drops it.
- Make the optional-module probe deadline test deterministic by waiting for its timer before advancing fake time and awaiting response settlement at the deadline. Preserve the deadline boundary and verify connector scope cleanup.
- Provider description stamping preserves connector prototypes and inherited
  classification. It defines `describe()` in place when possible, keeping class
  method receivers, and otherwise inherits through a wrapper with only its own
  `describe()` property. Discovery and calls retain the reviewed classification.
- Changelog assembly requires committed inputs and prints the git restore command
  for recovery after a failure or interruption. The suite guard checks Vitest's
  actual Node and Workers collection, including excluded directories and symlink
  targets (#705).
- Fence late downstream catalog publications when the SDK receives tools/list_changed, including first cache refreshes. Stop subsequent cache storage operations after cancellation or scope teardown, preserving complete catalogs and ordinary public/private cache hits.
- Keep core-protocol JSON-RPC refusals, server discovery, registered meta-tool results, and both MCP transports behind the request-scoped credential-echo redaction boundary. Modern direct-call security tests send the required mirrored address header and keep their credential-echo assertions.
- Complete dispatched downstream OAuth refreshes after caller cancellation and retain their grant commits through Workers waitUntil. Permanently refuse refresh fingerprints after ambiguous network, response-body, or deadline outcomes so later requests and isolates require re-consent without resending the token.
- Fence downstream OAuth refresh dispatch with a durable CAS state and a 20-second HTTP deadline. Expired unsent claims can be taken over; ambiguous dispatched tokens require re-consent and are never resent. Waiter timeouts, including blocked storage reads and local joiners, return retryable unavailable while keeping the grant. SQLite and D1 create and check TTLs with database time so isolate clock skew cannot expire a live holder.
- Block outstanding and ambiguous downstream OAuth refresh fingerprints across Restart and re-consent. A resolved fingerprint can be used once in a later epoch only when the code exchange observed its resolution before completing. Preserve pending holder liveness across resets and CAS-guard every resolution transition.
- Record downstream OAuth refresh-token fingerprints before dispatch with outstanding, ambiguous, and resolved state across grant epochs. Retry valid rotation commits without another HTTP request and require re-consent after every dispatched failure or exhausted commit. Waiter deadlines remain retryable without permitting token replay within the epoch or while the outcome remains outstanding or ambiguous.
- Bind downstream OAuth consents to their issuer, client, token endpoint, and discovery; advance the epoch when the issuer changes. Coordinate refresh redemption across isolates with shared CAS leases. Retry layout-2 credential cleanup after interrupted migration or reset, and require callback state for both OAuth adapters.
- **A downstream OAuth callback can no longer redeem its code after a restart,
  and a duplicate can no longer destroy the grant another completed.** The
  exchange claims its consent by compare-and-set after every read it depends
  on, then re-reads the epoch and sends the code in the reaction to that read:
  of duplicate callbacks exactly one sends, the rest get the flat 400 for an
  already-used link, and a restart published before the send fails the callback
  with nothing sent. A refused code invalidates only the client or tokens the
  exchange began with, and consumption is recorded on that consent alone, so a
  delayed duplicate never deletes or invalidates a newer consent Continue
  published (#697). A forced restart still reuses an issuer-bound registration
  and recovers from a refused one by registering again (#611).
- Preserve discrete catalog-change activity after SDK cache refreshes. Compare hash-only baselines per host-computed cache partition, retain request, owner, pool and deferred-write attribution, and disclose private catalog changes only to their admitted owner. Initial, identical, rejected and abandoned catalogs emit no change event.
- Match advertised resource URI templates with deterministic forward scans. Refuse ambiguous expression boundaries with resource_template_ambiguous and cap each read at 262144 template-plus-URI characters with resource_match_budget_exceeded. Operator diagnostics retain each typed refusal once without URI or template text. Keep scheme and authority literal, reject Unicode controls and format characters at every decoding layer, and allow safe multi-segment reserved and exploded paths.
- Show empty credential slots as credential_required. Permit Activity reads for authenticated non-interactive principals explicitly granted activityAccess, with connector, tool, personal-owner and pool disclosure checks. Record call-time classification, result byte counts and discrete catalog changes in nullable activity columns, retaining request grouping and legacy rows.
- Correct agent eval destination aliases and final-answer evidence grading, record runner limitations as typed N/A skips, and support offline regrading with complete saved grading inputs for future trials. Reject contradictory requested record facts and require a structured refusal outcome, and grade simulated URL-auth behavior for both runners. Commit sanitized final live Sonnet 5.5 and GPT-6-Luna baselines with per-task scores, concrete failure triage and the legacy join prompt ambiguity.
- Mark failed downstream input continuations as not retryable once their single-use nonce is consumed. Read failures without existing recovery prerequisites direct a fresh input round through the original call. Write reconciliation and auth recovery guidance stay unchanged; spent continuations must not be resent. Typed failure codes and first-call retryability are preserved.
- Classify a reviewed read as a write when its live schema digest changes or cannot be checked (#705). `call_tool` refuses it toward `call_destructive_tool`; `execute_code` refuses it before dispatch in read-only pools, while trusted programs may dispatch it. Legacy discovery filters such as `approval-required` select write classification, not host approval policy. Digests cover the whole schema, and oversized unchecked schemas fail closed. Request-local entries classify intake-redacted facts using the running release's review and deployment overrides. Complete SQL-backed SDK caches retain facts, not classification verdicts; retired registry catalogs are refreshed instead of preserving old read claims.
- Storage keys and list prefixes reject U+0000 (NUL) with `TypeError` on D1,
  SQLite, and memory storage before any storage access. Key builders reject
  unencoded NUL components, and state-file migration validates every key before
  importing. This prevents Node 22's `node:sqlite` TEXT results from truncating
  keys at NUL while preserving the existing `connecta_kv` TEXT table (#705).
- Use plain positional SQL parameters with values bound in statement order on
  both storage drivers. Node's SQLite driver prepares the shared SQL unchanged,
  without rewriting quoted text, on every supported Node version (#705).

### Removed

- **Breaking:** Workers KV, `fileStorage` from `@zackbart/connecta/node`, and the Worker
  example's copied `cloudflare-kv.ts`, `d1-storage.ts`, `d1-activity.ts`, and
  `d1-activity-row.ts` are removed, as is the Node template's
  `src/file-activity.ts`. `KVStorage.list` and `KVStorage.compareAndSet` are
  required, and `createConnecta` refuses storage missing either at construction.
  Every fallback for stores without compare-and-set is gone: downstream OAuth
  grant discard, stale-write cleanup, and generation fencing; OAuth handoffs and
  single-use connect links; and access-token rename and revocation.
  The Worker example binds one D1 database, `CONNECTA_DB`; the Node template
  keeps everything, activity included, in `CONNECTA_DATABASE` (default
  `./.connecta.sqlite`, `/data/connecta.sqlite` in the container), replacing
  `CONNECTA_STATE_FILE` and `CONNECTA_ACTIVITY_FILE` (#705).
- **Breaking:** Remove catalog drift counts from `/health`, `connecta doctor`, and activity. Remove the old optional drift-count channel and its event type. Keep discrete catalog-change events in the ordinary activity timeline. Authenticated connector status and the maintainer-run provider check retain drift observations.
- **Breaking:** Remove built-in artifacts: the `connecta/artifacts` subpath, `artifacts:` config
  slot and `artifactOrigin`, operator pages and navigation, scheduled refresh,
  and agent tools and guide. Publishing belongs in dedicated services.

  Delete the `connecta/artifacts` import and `artifacts:` configuration, plus
  `artifactOrigin` if set; a configuration that still contains either key fails
  at construction with a `ConfigError`. Remove `CONNECTA_ARTIFACTS` and refresh timers or cron
  handlers. Dedicated artifact bindings or storage can optionally be dropped.
  Existing artifact data is left untouched and ignored; nothing migrates, reads,
  or deletes it as part of this removal (#709).

### Security

- Bind GitHub repository grants to repository IDs and narrow installation tokens with `repository_ids`. Renames retain their grants; transfers and replacement repositories at reused names cannot inherit cached access. Verify discovery and search repository IDs before returning data.
- Collect sent credentials across every connector context in one upstream request
  and redact meta-tool, guest bridge, and serialized MCP outputs at one shared
  boundary. Redact failed catalog listings before shared refresh publication and
  keep catalogs and result stashes sanitized before caching.
- Refuse credential echoes in normalized downstream OAuth metadata and saved authorization URLs, and restrict operator failure origins. Use an eight-character floor for all echo matching and warn once when configured secrets are below it.
- Resource URI template matches now re-check the final authority, host interpretation, and path. Matching refuses Unicode separators, URI syntax lookalikes, and dot segments while preserving encoded-percent literals, ordinary percent-encoded UTF-8 path segments, and bounded matching.
- Redact credentials used by a call from agent-facing downstream diagnostics,
  tool results, and nested errors across all connectors and guest program calls.
  The per-call secret set stays in memory and covers credential slots, auth
  headers, bearer tokens, URL encodings, and base64 forms. Register final outgoing
  requests, including auxiliary OAuth headers and query credentials. Redact mixed
  JSON escapes and joined text blocks after unwrapping and before paging, emits,
  or program returns. Cache one matcher per secret set. Match
  credentials of at least eight characters to avoid corrupting ordinary text with
  short Basic usernames; Connecta's own messages never quote credential values.
- Register credentials sent during remote MCP discovery and retries, and redact every catalog metadata string before retaining definitions or caching catalogs. Refuse the complete catalog when redaction would change a tool name, preserving dispatch names and catalog completeness.
- Refuse redirects for credential-bearing OAuth token requests in remote MCP and static API connectors. A redirected refresh requires re-consent without another send. Keep spent fingerprints across grant epochs. A new consent can use a byte-identical refresh token only after the earlier dispatch resolved and the consent observed that resolution.

## 0.28.1 — 2026-10-05

This patch adds six maintained connections for church operations and the
downstream OAuth they needed. Planning Center, Overflow, Tithe.ly, Breeze ChMS,
and Church Community Builder (Pushpay ChMS) are hand-written `api()` surfaces
over their whole APIs, with every money-moving write behind approval; Basecamp
proxies 37signals' hosted MCP server. Church Community Builder accepts only
OAuth, so `api()` connectors can now declare a static OAuth 2.0
authorization-code grant that reuses the `remoteMcp()` machinery. Each
connection is a new opt-in provider subpath and the OAuth grant is opt-in per
connector: existing imports, connector declarations, credentials, and
deployment behavior do not change. Two fixes a deployment may notice: a forced
OAuth restart no longer reuses a client registration the provider has deleted
([#611](https://github.com/zackbart/connecta/issues/611)), and a failed OAuth
code exchange is now logged as fixed text rather than the provider's message.
Internally, the guarded transport can repeat a query key for an array value,
and `api()`'s builder moved into its own module so OAuth stays out of bundles
that never use it.

### Added

- **Downstream OAuth on `api()` connectors.** A hand-written connector can
  declare `oauth: { authorizationEndpoint, tokenEndpoint, clientId,
  clientSecret?, tokenEndpointAuthMethod?, scope?, pkce?, authorizationParams?,
  tokenRequestHeaders?, apiOrigins }` for a REST API that accepts only the authorization code grant,
  such as Church Community Builder. Nothing is discovered or registered: the
  endpoints and the provider-issued client are configuration, and the client
  secret comes from the deployment's environment and is never stored. Handlers
  call `ctx.oauth.fetch(url, init)`, which sends the calling owner's token as a
  bearer to a declared origin only, answers a 401 with one coordinated refresh
  and one replay, and otherwise fails `auth_required`. The grant is the
  `remoteMcp()` grant underneath — the same sealed epochs, shared and personal
  ownership, rotating-refresh coordination, dead-versus-outage verdicts,
  `/oauth/callback/<id>`, `authorize_connector`, and operator Connect,
  Restart, and Disconnect. `oauth` and `credential` are exclusive on one
  connector. See [downstream OAuth on `api()`](./documentation/auth.md#downstream-oauth-on-api).
- **Church Community Builder (Pushpay ChMS) connection.**
  `@zackbart/connecta/providers/ccb` exports `ccb(id, { purpose, environment,
  mode, clientId, clientSecret, access?, scopes?, subdomain? })`, a
  hand-written v2 REST connection over `api()`'s OAuth grant. `environment`
  (`production` or `sandbox`) and `mode` (`system`, one church-wide grant an
  administrator approves; `identity`, each person signing in as themselves
  with a personal grant) are required, because CCB credentials do not cross
  environments and the two modes reach different data. Twenty-four named reads
  cover people and families, groups and participants, events and attendance,
  forms and responses, processes and queues, scheduling, notes, and giving
  metrics and pledges, with projections that drop allergies, giving
  identifiers, and prayer requests unless `raw: true`. `ccb_api_get` and
  `ccb_api_search` reach every GET and advanced search read-only, and
  `ccb_api_mutate` ships only when a write scope is requested. A default
  60-per-minute admission window per endpoint transcribes CCB's documented
  limit, and `npm run providers:check -- --provider ccb` compares the 41
  touched endpoints with Pushpay's published OpenAPI document. Clients are
  issued by hand through Pushpay's API access request form.
- **Maintained Planning Center connection.**
  `@zackbart/connecta/providers/planning-center` exports `planningCenter(id,
  options)`, a hand-written `api()` surface over Planning Center Online's REST
  API with no SDK and no new dependency. Named tools cover the jobs church
  staff run — People search, profiles, contact records, lists, workflows and
  card actions, notes, custom fields, and form submissions; Services plans,
  teams, schedules, songs, and scheduling; Groups memberships and events;
  Check-Ins attendance; Calendar occurrences; Registrations signups; and Giving
  donations, funds, batches, pledges, and recurring gifts as reads only — with
  JSON:API flattened into lean records and `raw: true` beside them.
  `pco_api_get` (read-only) and `pco_api_mutate` (always approval-gated) reach
  every other endpoint, including every write that moves money. The credential
  is a personal access token as two labeled fields, and the Test action names
  the person and organization it acts as. Every request sends a reviewed
  `X-PCO-API-Version` per product and a configurable `User-Agent`, and the
  default call budget transcribes Planning Center's 100 requests per 20
  seconds. `npm run providers:check -- --provider planning-center` compares
  the touched endpoints with Planning Center's per-product OpenAPI documents
  and reports a newly published version of any pinned product. Planning
  Center's own hosted MCP server was considered and is not wrapped: its writes
  stop at People.
- **Maintained Overflow connection.** `@zackbart/connecta/providers/overflow`
  ships 16 projected reads over contributions, deposits and their line items
  and totals, refunds, chargebacks, donors, recurring gifts, payment methods,
  campaigns, locations, Tap events, and webhook delivery logs, plus a
  read-only GET hatch and a destructive JSON-mutation hatch that carries every
  Overflow write — charges, payment authorization, refunds, recurring-gift
  changes, and donor edits — to the host's approval prompt. `environment`
  (`"production"` or `"staging"`) is required with no default, the credential
  is one operator slot with `clientId` and `apiKey` fields, list rows keep
  donor contact details and webhook payloads out unless `raw: true`, and the
  default admission budget transcribes Overflow's 120 requests per minute per
  client. `npm run providers:check -- --provider overflow` compares all 38
  operations with the OpenAPI document Overflow publishes on staging.
- A maintained Tithe.ly giving connection, `tithely(id, { purpose, environment })`
  from `@zackbart/connecta/providers/tithely`: a hand-written `api()` surface
  over Tithe.ly's v1 REST API. `environment` (`"live"` for tithe.ly, `"test"`
  for tithelydev.com) is required with no default, because Tithe.ly's key pairs
  are environment-specific and carry nothing that says which. The credential
  slot takes the public and private keys as two fields, refuses an obviously
  swapped pair without a request, and its Test action reports the organization
  the keys reach; API access is by request through support@tithe.ly. Named
  read-only tools cover organizations and their funds, donor accounts, charges
  by organization or donor and created-date range, recurring gifts, and
  payment-method metadata, with amounts as integer cents, dates as ISO 8601,
  `hasMore` paging, and organization projections that omit payout bank and
  legal-contact details. Every write moves money or donor payment state and is
  reached only through the always-destructive, form-encoded
  `tithely_api_mutate`; `tithely_api_get` reaches every v1 read. No call budget
  is declared, since Tithe.ly publishes no rate limit.
  `npm run providers:check -- --provider tithely` digests the OpenAPI snippet
  each reference page embeds, for every documented v1 operation.
- A maintained Breeze ChMS connection (Tithely Church Management since
  2025-11-11) at `@zackbart/connecta/providers/breeze`:
  `breeze(id, { subdomain, purpose })` binds one church's
  `<subdomain>.breezechms.com` — validated as a single hostname label at
  construction, so no argument can steer the API key elsewhere — with an
  operator `Api-Key` slot tested against the account summary. Named reads cover
  people, profile fields, tags, events, calendars, attendance, forms,
  volunteers, the account log, and giving (`list_contributions`, `list_funds`,
  which call endpoints Breeze stopped documenting in 2023 and still serves);
  named writes add and update people, assign and unassign tags, and record a
  check-in. Because Breeze sends writes as GET too, the escape hatches split by
  endpoint rather than method: `breeze_api_get` admits only a reviewed
  allowlist of read endpoints and their documented parameters, and the
  destructive `breeze_api_mutate` reaches everything else. No admission budget
  is declared, since Breeze documents no rate limit; drift is review-only,
  since it publishes no machine-readable specification.
- **`basecamp()` — a maintained Basecamp hosted-MCP connection** at
  `@zackbart/connecta/providers/basecamp`, proxying
  `https://mcp.basecamp.com/mcp` — a server 37signals runs but has not
  documented or announced. OAuth only, and `clientMetadataUrl` is required:
  Basecamp restricts dynamic client registration for HTTPS callbacks, so a
  deployment hosts a Client ID Metadata Document listing
  `<publicUrl>/oauth/callback/<id>`, and construction throws without one. A
  grant reaches exactly one Basecamp account, chosen at consent, so the guide
  leads with that, names `get_me` to confirm it, and a second account is a
  second connector. All 227 tools in the live catalog are classified (105
  read-only, 34 additive, 88 destructive); the four verdicts that part from the
  server's own annotations, and `create_stream_ticket`'s agreement with its
  read-only claim, are argued beside their rows. No access mode ships: the MCP
  client requests the scope Basecamp's challenge names, so a `read` option
  would be a label rather than a limit. Personal access tokens are not offered,
  because nothing shows this endpoint accepts one. No default `callAdmission`:
  Basecamp's limits are dynamic, multi-tier, and metered at its own server's
  IP. With no public setup page or inventory, `npm run providers:check` reads
  the server's OAuth discovery instead — the resource names the endpoint and
  the authorization server still accepts metadata-document clients — and
  catalog drift is runtime-only.

### Fixed

- **A forced OAuth restart can no longer wedge on a purged client
  registration** ([#611](https://github.com/zackbart/connecta/issues/611)).
  Restart already carried an issuer-bound dynamic registration into the new
  epoch; it carried it unconditionally, and a provider that had forgotten the
  client refuses it at consent without ever redirecting back, so every later
  Restart reused the same dead client and only Disconnect escaped. A carried
  client is now carried again only once a grant in its epoch proves the
  provider still knows it, so two restarts in a row with no consent between
  them register at most once more. A URL-based client (`clientMetadataUrl`)
  and a client whose secret has expired are never carried. Continue no longer
  hands back a pending consent URL whose client a callback's `invalid_client`
  has dropped; it starts a flow that registers instead. Static `api()` OAuth
  clients are configuration and unaffected.
- **A refresh rotation saved after its request was cancelled keeps its
  issuer.** When the token endpoint answered after the owning request left,
  connecta persisted the rotated tokens itself but unbound, and the next
  issuer-aware read adopted them for whichever authorization server the
  connector named by then — so a connector repointed at another server would
  send the rotated refresh token there. The recovery save now stamps the issuer
  the refresh answered to, as the SDK's own save does, and a repointed connector
  fences the grant instead.
- **A failed OAuth code exchange no longer writes the provider's message to the
  operator log.** The SDK quotes a token endpoint's `error_description` or raw
  body, and a provider that echoes a `client_secret_post` request put the client
  secret, code, and verifier in the log. The callback now logs fixed text and,
  when the error carries one, a standard OAuth error code from an allowlist.

## 0.28.0 — 2026-10-04

This minor release removes program pauses ([#672](https://github.com/zackbart/connecta/issues/672)).
`execute_code` programs run explicitly read-only tools and the writes
`execute.approval` exempts, and every other write is its own
`call_destructive_tool` call, so the host's permission prompt on that call is
the only approval there is. Hosts approve one tool call at a time, and under
always-allow or bypass modes the agent called `resume_execution` itself: each
pause cost a round trip and a full replay and protected nothing. What breaks:
`resume_execution` is gone, so the surface is seven tools again, and a host
allow-list or cached tool list naming it should drop it.
`execute.resumableWrites` and `execute.pausedRunTtlSeconds` now refuse to
construct with an error naming
the removal — delete them, including the Worker example's
`execute: { resumableWrites: false }` line. A program's non-exempt write now
fails `destructive_tool_requires_approval` with a `nextAction` for
`call_destructive_tool`, exactly as it did on deployments without resumable
writes, and a run never returns `{ paused: … }`. `Date.now()` and
`Math.random()` inside a program are the runtime's own again rather than pinned
per run. A deployment that sets neither option and whose programs only read
can ignore all of this: approval exemptions, `execute.maxWrites`, storage
contracts, and the D1 activity schema are unchanged, and any paused runs left
in storage expire on their own TTL. The Node template now pins 0.28.0.

### Removed

- `resume_execution`, the run journal, deterministic replay, compare-and-set
  run claims, and the pinned clock and randomness (code-mode `P6`) that
  existed only so a replay could match. `W1`–`W8`, `W11`, `P6`, and `X12` are
  retired clause ids.
- The pause-only error codes: `execution_paused`, `pending_write_too_large`,
  `journal_too_large`, `execution_interrupted`, `execution_diverged`,
  `execution_claim_lost`, `approval_mismatch`, `execution_token_stale`,
  `execution_in_progress`, `execution_expired`, `execution_not_found`, and
  `resumable_writes_unavailable`. `write_outcome_unknown` stays, for an exempt
  write that was sent and never answered.
- `resumableWrites` from `/health`, and the "resumable writes off" note from
  `connecta doctor`, which now verifies the exact seven-tool surface.
- The pause and resume agent eval tasks.

### Changed

- The MCP instructions, the `execute_code` description, and the `usage` skill
  describe the read-only program route: reads and config-exempt writes in a
  program, every other write through `call_destructive_tool`. The description
  states the exempt-write budget.
- `execute.maxWrites` now bounds only config-exempt writes, the one kind a
  program can still send. Its default stays 10.
- Activity no longer emits `paused` or `approved` outcomes, the
  `resume_execution` source, or an `approval` scope. The types keep them as
  read-only history, the operator UI still renders older rows (a historical
  pause now reads "Paused for approval"), and the D1 example still stores and
  reads the `approval` column.
- QuickJS still runs its child with `TZ=UTC`, now for parity with a Dynamic
  Worker's local time rather than for replay.

## 0.27.0 — 2026-10-01

This minor release moves the runtime to stable Effect v4 and fixes execution,
OAuth, storage, and operator recovery. Deployment APIs and the eight MCP tools
keep their existing contracts, and the Node template now pins 0.27.0.
Development requires TypeScript 5.9.3 or newer within 5.x.

Duplicate API tool names now fail at construction. Memory, file, and D1 storage
refuse TTLs that cannot produce finite expirations. Artifact quotas reserve 8 KiB
for frame metadata, reducing the available content allowance by 4 KiB, and apply
to historical snapshots too. Artifact render checks use the deployment's viewer
theme.

### Changed

- Pin Effect to `4.0.0`, replacing `4.0.0-rc.117`, and align the optional
  Alchemy setup instructions with the stable pin.
- Require TypeScript 5.9.3 or newer within 5.x for repository and Node-template
  development, matching Effect v4's TypeScript 5.9 minimum.

### Fixed

- Refuse already-aborted deadline operations and preserve explicit `null`
  cancellation reasons (#660) (#661).
- Return structured failures for malformed executor replies (#662).
- Close callback and credential-test connector scopes after their final use,
  keeping cleanup bounded and best-effort (#663) (#664).
- Prevent concurrent OAuth state handoffs from replacing another owner on
  storage that supports atomic claims (#665).
- Show retryable Activity errors for unreadable pages and discard superseded
  pagination responses (#666) (#667).
- Reject invalid TTLs in memory and D1 storage before mutation, and match NUL
  bytes literally in D1 list prefixes (#668) (#669).
- Enforce catalog count and byte ceilings even when discovery is invalidated
  while the listing is in flight (#644).
- Retain OAuth cleanup lineage after uncertain storage commits, preserve
  concurrent token rotation and revocation during issuer migration, and isolate
  refresh coordination by credential owner (#645) (#646) (#648).
- Return `null` for absent prototype-named credential fields (#647).
- Reserve enough artifact frame metadata for valid document names and titles,
  enforce current quotas on historical snapshots, and reject refresh scan
  cursors that fail to advance (#649) (#658) (#650).
- Reconcile connector state after failed operator mutations, ignore older data
  reloads, and keep malformed collection responses recoverable (#651) (#652)
  (#653).
- Keep committed file snapshots consistent after rename, quarantine malformed
  entries, and reject TTLs that cannot produce finite expirations (#654) (#655)
  (#656).
- Reject unreadable successful responses and malformed build-log streams from
  named Vercel tools, preserving raw API response bodies and no-content
  mutations (#657).
- Keep queued catalog mutations alive across Worker requests while preserving
  cancellation and storage ordering (#623).
- Release failed access-token reservations before lookup publication, close
  failed OAuth callback transports, and persist accepted rotating refresh tokens
  after owner cancellation without reviving disconnected generations (#624)
  (#625) (#626).
- Count historical writes across divergent resumptions and bound resumed write
  answers by the journal limit, retaining truthful outcomes for writes already
  sent (#627) (#628).
- Roll back rejected file-storage mutations, preserve prototype-named keys,
  expire entries at their TTL boundary, and quarantine invalid snapshot roots
  without losing their original bytes (#629) (#630) (#631) (#632).
- Ignore superseded artifact-list responses, preserve newly created tokens when
  an older list finishes, and reload a confined artifact shell when signing in
  again (#633) (#634) (#635).
- Advance artifact listings through empty continuation pages, refuse already
  cancelled render checks, and validate Markdown with the viewer's theme across
  writes and refreshes (#636) (#637) (#638).
- Prevent doctor redirects from forwarding Cloudflare Access credentials,
  reject unreadable successful Notion responses, and reject duplicate API tool
  names before classification and dispatch can disagree (#639) (#640) (#641).

## 0.26.3 — 2026-09-28

This patch lets downstream OAuth connections use a public client metadata
URL when a server supports URL-based client IDs but restricts dynamic
registration. Existing OAuth configurations keep their current behavior.
The Node template now pins 0.26.3.

### Added

- `remoteMcp` OAuth auth accepts `clientMetadataUrl` and default `scope`.
  The SDK negotiates URL-based client IDs, falling back to dynamic registration
  when unsupported. Existing PKCE, issuer binding, encrypted storage, refresh,
  and disconnect remain in use. Invalid settings fail at construction.

## 0.26.2 — 2026-09-27

This patch restores named client tokens as an optional auth module. Deployments
upgrading from v0.23 can keep their existing stored records and client secrets,
without rotation, by configuring `accessTokens(storage)` with the same storage
namespace and preserving their identity grants. The old boolean configuration
must be replaced. Deployments that omit the module are unchanged. The eight MCP
tools remain unchanged, and the Node template now pins 0.26.2.

### Added

- `@zackbart/connecta/auth/access-tokens` verifies v0.23 `cta_…` tokens and
  restores create, show-once, list, rename, and revoke in the operator UI.
  `identity.accessTokenManagement` explicitly permits interactive operators;
  client tokens cannot administer tokens or connection credentials. New issuance
  requires atomic storage and reserves capacity across concurrent instances.

### Fixed

- Existing token ids, activity labels, and principal bindings survive the upgrade.
  Malformed or corrupt records fail closed, including principal fields that
  JavaScript regular expressions previously coerced into strings. Revocation
  deletes the admission lookup before updating metadata.


## 0.26.1 — 2026-09-26

This patch fixes slow OAuth restarts, unbounded downstream authorization waits,
and operator pages that signed people out after a temporary load failure.
Connect now opens consent in one click, and browser-facing pages share the
configured theme. Agent guidance preserves one-time write results and keeps
an authorized batch in one resumable program. Approval defaults and the eight
MCP tools are unchanged. No configuration or storage migration is required;
deployments without the operator UI can ignore the page changes. OAuth starts
abort downstream work after 30 seconds, but uncancellable storage resets and
cleanup must finish before the response. Restart reuses a matching client
registration; a revoked client may still fail at consent or callback and need
another restart. The Node template now pins 0.26.1.

### Added

- **Continue or restart an operator OAuth start.** `POST /ui/oauth/<id>`
  takes `?mode=continue` or `?mode=restart`. `restart`, still the default
  when `mode` is absent, creates a new epoch and clears the grant and
  discovery while retaining a matching issuer-bound client registration. `continue` hands back the pending
  authorization URL when it was written in the last ten minutes. Otherwise it
  starts a flow in the current epoch, reusing a stored registration when one
  exists. A first connection still registers dynamically. A disconnected
  connector resets first. A response with a URL now carries `reused`. A continue that reused a
  URL or found the connection healthy leaves the cached catalog alone. Any
  other `mode` is a 400. After a `publicUrl` change, continue keeps a client
  registered for the old callback, which the authorization server refuses;
  restart recovers. `ConnectorStatus` gains the optional
  `authorizationReused`, set by `remoteMcp()`'s `startAuth`.

### Changed

- **Pending authorization URLs expire for reuse.** A non-forced `startAuth`,
  including `authorize_connector` without `force`, reissues a pending URL only
  when it is under ten minutes old. The pending URL's envelope now records its
  write time, which older readers ignore. A URL written before this release,
  or under a pre-epoch generation, starts a fresh flow instead.
- **OAuth cleanup deletes run concurrently.** A restart's epoch cleanup,
  `clearPending`, and `invalidateCredentials("all")` keep up to six deletes
  in flight, the Workers limit on simultaneous connections. Every delete is
  still attempted, and a falsy rejection now counts as a failure. A retired
  epoch's manifest is still removed only after all of its values. Catalog
  invalidation deletes the root and its chunks together under the registry's
  chunk I/O bound, so a failed root delete no longer skips the chunks.

- Every page connecta renders for a person now shares one token layer and one
  layout: the operator shell, the OAuth callback, a browser's 404, and the
  artifact frame follow `branding.theme` and light or dark. The OAuth callback
  names the outcome in its heading with a status mark, names the connector by
  title only after the state check, uses `branding.productName` in its copy,
  and folds the agent fix prompt under "Details for the operator". Refusals
  stay byte-identical across connectors and paths.
- A request whose `Accept` names `text/html` gets a themed 404 page; every
  other client keeps the plain `Not Found` body.
- Markdown artifacts take the deployment's resolved scheme and tokens instead
  of the OS palette, and drop an opening `# Heading` that only repeats the
  title the viewer already shows. The frame waits on the viewer's surface with
  a loading line, and says so if the page never arrives.
- Without the operator UI, callback and 404 pages no longer link the default
  `/favicon.svg`, which only the UI serves.
- The operator UI starts OAuth in one click. Connect opens the provider's
  page in a new tab straight away and asks the server to continue a pending
  authorization rather than restart it; only Reconnect on a healthy
  connection restarts, behind an in-page confirm. A tab returning to the page
  quietly re-reads the status of connectors waiting on authorization.
- Operator UI notices appear in the card that caused them, in fixed
  sentences rather than the route's error text; problems fixed by authorizing
  or adding a credential are warnings rather than errors, with one primary
  action per row. Activity and artifact states, the confirm dialogs, the
  mobile masthead, and the vocabulary shown to people (outcomes, actors,
  timestamps) now read the same across pages and use `branding.productName`.

### Fixed

- Operator OAuth starts now abort downstream discovery and registration after
  30 seconds or browser cancellation, with a fixed timeout response. Every
  reset already started by the request, including issuer-mismatch recovery,
  drains before catalog invalidation and response so a delayed generation
  write cannot replace a later flow. These uncancellable storage waits can
  exceed the deadline. Disconnect still finishes after browser cancellation.
- Forced OAuth restarts reuse registrations bound to the issuer, redirect URI,
  client metadata, connector settings, and owner partition. Credentials are
  re-sealed for the replacement epoch, and fresh discovery detects issuer
  changes. Disconnect and issuer-mismatch recovery discard the registration.
  The SDK cannot detect a revoked client while constructing a consent URL;
  a callback refusal clears it so the next restart can register again.
- Agent sampling advice now applies to reads. For a one-time write, agents
  reduce the full result in the program or page a direct-call result through
  `get_result`, without repeating the write to recover discarded output.
- Authorized batches stay in one resumable program. Guidance explains how
  tool-scoped approval covers repeated calls to one address while other
  approval-required writes retain their own approvals. The call-scoped
  default and host enforcement are unchanged.
- **A restart's cleanup no longer grows with every earlier restart.** Each
  OAuth restart re-deleted every epoch the connector had ever retired, one key
  at a time, and restart 1,001 failed forever with a full cleanup backlog. A
  restart now deletes the epoch it retires, retries any of the eight most
  recent epochs whose cleanup failed (their manifest outlives their values),
  and sweeps at most 16 epochs retired more than 24 hours ago, dropping each
  from the lineage only when all of its keys are gone. A Disconnect that
  reported a failed cleanup still deletes the old grant when retried. The
  cleanup work stays bounded independently of earlier resets. Residue a late
  writer leaves in a younger epoch stays unreadable behind the fence until the
  sweep reaches it. A late writer whose cleanup fails in an epoch already
  listed now restarts that epoch's grace. The accepted assumption is that no
  request holds a retired epoch for a day. The lineage records retirement
  times in a sibling record older releases ignore, and its cap rises to 5,000
  epochs. A connector stuck at the old 1,000 wall restarts the day it
  upgrades. Rolling back is clean unless a lineage has grown past 1,000. See
  [auth](./documentation/auth.md#starting-restarting-and-retiring-an-oauth-epoch).
- A failed or unreachable `/ui/data` no longer signs the operator out. Only a
  401 or 403 on that read returns to the token gate; anything else keeps the
  page and offers Retry. A connector whose details fail to load says whether
  the session, the browser's connection, or the downstream service is at
  fault, and only the last offers the fix prompt.

## 0.26.0 — 2026-09-25

Programs can now write with host approval. When a program reaches a tool that
is not explicitly read-only, it pauses before the call and returns the exact
address, arguments, and a token. The new eighth MCP tool,
`resume_execution`, repeats that call to show the host the real write and
replays the program from its journal without resending an uncertain outcome.
`tools/list` now has eight tools on every deployment, so client allowlists and
`connecta doctor` installations pinned to 0.25 need updating. Resumable
writes turn on by default when storage supports `compareAndSet` (memory, file,
or the Worker example's D1 adapter); a program write that previously failed
now pauses. Cloudflare KV cannot make that claim atomically, so resumable
writes stay off there. Set `execute.resumableWrites: false` to silence its
startup warning. Program clocks and randomness are pinned for replay.

Artifacts arrive as an optional module with versioned JSON documents, a
sandboxed viewer and library, and scheduled refresh of one data document from
a read-only program. A deployment supplies a Node timer or Worker cron;
connecta starts no background job. Stored pages use the operator sign-in,
and a dedicated artifact origin may require signing in again because browser
storage belongs to one origin. Page scripts run with an opaque origin and no
network by default; only explicitly allowlisted script, style, and font
origins may load. Artifact version and configuration writes are approval-exempt inside
programs by default; deployment config can restore the approval prompt.
`run_refresh` requires host approval and is excluded from that exemption.
Deployments that omit the module need no
artifact storage, R2 bucket, cron, browser binding, or second domain.

Before upgrading a Worker deployment that uses D1 activity, add the
`approval` column shown below. Every admitted `/mcp` request, on Node and
Workers, has a five-minute total lifetime by default; set
`admission.requests.maxDurationMs` above any longer authorized request. The
Worker example also enables `enable_request_signal` for live disconnects.
To add artifacts to that example, use CAS-capable D1
storage, optionally R2 for bodies, and explicitly configure any CDN origins.
The Node template now pins 0.26.0 and shows the optional artifact timer.
`ConnectorCallErrorCode` gains `conflict` for stale artifact edits, while an
identity can opt into reviewed exact tool grants that remain visible only while
the loaded catalog classifies them read-only. The operator UI no longer
returns downstream OAuth or credential-test text in notices; callers that
read those route messages must use the fixed outcome and consult server logs
for diagnostics.

### Added

- **Guarded read-only identity grants (#601).** A deployment may put
  `{ tool: "connector.tool", requireReadOnly: true }` in
  `identity.connectorAccess`. The reviewed exact address stays visible only
  while its loaded catalog explicitly says read-only without a contradictory
  destructive hint. A reclassified tool disappears from discovery and every
  call path, including `call_destructive_tool` and approval-exempt programs;
  new names are never added automatically. Existing string grants keep their
  additive meaning, and a pool can still only narrow the identity's view.
  A stale catalog or a dishonest downstream annotation remains a trust limit.

- **Resumable writes and `resume_execution` (#565).** A program's call to a
  tool that is not explicitly read-only pauses the run before anything is
  sent and returns `{ paused: { address, args, token, expiresAt, nextAction,
  hint } }`. `resume_execution` — always listed, annotated destructive — must
  repeat the address and args exactly (`approval_mismatch` otherwise, before
  anything is claimed); it claims the run by compare-and-set and replays the
  program from a journal in the caller's result storage, answering every
  earlier host call from its record — no catalog, permit, connector, or
  activity — and sending the approved write once. `approval: "tool"` approves
  the rest of the run's calls to that tool. Each live write is marked on the
  run's header before it is sent, so racing or crashed resumes never send it
  twice. A write sent but never answered — or answered with anything short
  of a refusal or the downstream tool's own error — stops the run as
  `write_outcome_unknown`, even beside a concurrent pause, and is never sent
  again; a program that stops matching its journal fails
  `execution_diverged`; a resumed play that sent writes and then ended without
  pausing (a sandbox failure, a lapsed claim) fails `execution_interrupted`
  rather than replaying reads it never journaled. Every error from a resumed
  play carries `writes` counts, and once a write landed or may have, its
  advice is to check those before re-running rather than a plain re-run; a
  run that sent writes keeps those counts past its deadline. Every paused-run
  storage call has a deadline (the host-call deadline, at least 5 s), so
  storage that stops answering fails the run rather than holding it. A paused
  run survives a restart and expires `execute.pausedRunTtlSeconds` (default 1,800) after its
  first pause; `execute.maxWrites` (default 10) caps a run's writes on top of
  the host-call budget. `execute.resumableWrites` defaults to whether the
  storage has `compareAndSet`; `true` without it refuses to construct.
  `/health` reports `resumableWrites`, and `connecta doctor` expects the eight
  tools and says when resumable writes are off. See code mode "Pausing and
  resuming" (`W1`–`W11`, `X12`).
- **Config approval exemptions (#566).** `execute.approval` maps connector ids
  and `connector.tool` addresses to `"never"` or `"ask"`: a program calls an
  exempt write without pausing, while it still spends the write budget, is
  journaled, and records activity. The address wins over the connector entry,
  which wins over a connector's own `approval: "never"` default — reserved for
  connectors connecta ships, such as the artifacts connector — so
  `"ask"` switches such a default off. It works with resumable writes off
  too, where an exempt write the program leaves unawaited still finishes
  before the run ends, and one with an unknown outcome is the result. Exempt is never read-only: discovery keeps the tool approval-required
  and marks its row `approval: "exempt"`, `call_tool` still refuses it, and no
  downstream annotation can grant it. An unknown connector id, or an `api()`
  address its tools do not include, refuses to construct. The operator UI's
  per-tool badge gains its third state, "exempt from approval".
- **Activity for pauses and approvals.** `ActivityOutcome` gains `paused` and
  `approved`, both with zero attempts; `ActivityCallSource` gains
  `resume_execution`; `ToolCallActivityEvent` gains an optional `approval`
  (`"call"` or `"tool"`), set only on an approval. All three are enums — the
  approved arguments are never recorded. The Worker example's D1 activity
  store writes an `approval` column; add it with
  `ALTER TABLE tool_call_activity ADD COLUMN approval TEXT;` before deploying
  the updated adapter. The operator activity page labels both outcomes and
  says what an approval covered.
- **Artifact storage and validation, at `@zackbart/connecta/artifacts`
  (#562).** `kvArtifactStore(storage, { blobs?, prefix? })` keeps artifacts
  in any `KVStorage` with `compareAndSet` and `list` — one head record per
  artifact, swapped by compare-and-set, with every earlier version immutable
  beside it and bodies content-addressed — and refuses Cloudflare Workers KV
  at construction, because a write that cannot compare-and-set its head can
  lose a teammate's edit. `validateArtifact({ kind, source, documents? })` is
  the static check every save runs: one `id="artifact-root"`, no frames,
  plugins, forms, or `<base>`, external scripts only from explicitly
  allowlisted origins, and no relative or unapproved network resource URLs,
  with a line number and a fix in every message. The Worker example gains
  `r2-artifact-blobs.ts` for keeping bodies
  in R2 beside a D1 store. The subpath adds no dependency and no Effect.
- **The built-in artifacts connector (#562, #564).** `createConnecta({ artifacts:
  artifacts({ store }) })` appends an `artifacts` connector with five reads —
  `list_artifacts`, `get_artifact`, `get_document`, `validate_artifact`, and
  `get_refresh` — and nine writes: `create_artifact`, `update_artifact`, `patch_artifact` (exact
  find/replace, every edit matching once or nothing changes),
  `set_documents` (plural and atomic), `rollback_artifact`,
  `archive_artifact`, `restore_artifact`, `set_refresh`, and `run_refresh`.
  Version-changing writes name their expected base, and every write records
  its actor from the request's authorization. The connector skips approval, except for `run_refresh`,
  inside `execute_code` through its own `approval:
  "never"` — `execute.approval: { artifacts: "ask" }` turns that off — while
  still spending the write budget and recording activity; `call_tool` still
  refuses it. The connector serves a publishing guide as
  `connector:artifacts`, required before the first write. An optional
  `renderCheck` hook receives the exact frame document and CSP a viewer will
  load and can refuse a write; without one, static validation is the floor.
  The module needs `publicUrl`, and a configured connector named `artifacts`
  refuses to construct.
- **Artifact library and sandboxed viewer (#563).** `/artifacts` lists pages;
  `/artifacts/<id>` opens one after the same inbound sign-in as the operator
  UI. A viewer snapshot pins exact view and document versions. Page HTML runs
  in an opaque-origin frame with no fetch or worker access. A deployment may
  allow exact CDN origins for scripts, styles, and fonts; none are allowed by
  default. With `artifactOrigin`, the main host redirects artifact paths and
  the dedicated host serves no MCP or operator routes. A browser bearer stored
  on the main origin must be entered again on the artifact origin; the redirect
  carries no credential.
- **Scheduled artifact refresh (#564).** `set_refresh` attaches a versioned
  program for one data document on a manual, daily, or weekly schedule;
  `run_refresh` triggers it now, and `get_refresh` reports freshness and a
  bounded run history. The module's `runDue()` is called by the deployment's
  Node timer or Worker cron, never by a core background loop. Runs use only
  shared connectors' explicitly read-only tools within the setter's current
  identity and pool grants, and stop if publishing permission is revoked.
  Connector approval exemptions cannot permit a scheduled write. Runs claim
  the artifact by compare-and-set and validate returned JSON, including any
  configured render check, before publishing a new document version. A failure keeps the last good value and marks the page
  stale without rendering raw failure text in the library or viewer. Each tick
  starts at most ten due pages; the Node template and Worker example show the
  optional wiring.
- **`conflict` (#562).** A new `ConnectorCallErrorCode` for a write whose base
  someone else already moved past, never retryable as-is, with an optional
  bounded `current` map (at most 20 whole-number entries) on
  `ConnectorCallError` and `CallErrorDetails` saying where things stand. A
  program reads it as `err.details.current`; a top-level call returns it in
  the structured error. A write refused with `conflict` inside a program is a
  known failure (`W9`), not an unknown outcome.

### Changed

- **`execute_code` asks for a zero-argument program (#602).** Its guidance now
  shows `async () => { ... }`, with `connecta` supplied as the sandbox global.
  Passing `connecta` as an arrow parameter shadows that global and fails; the
  accepted source forms and execution rules have not changed.
- **Worker resource setup has an optional Alchemy guide (#567).** It covers
  account resources and adoption while keeping the Worker script, domains,
  Browser Rendering, and cron deployment with Wrangler until Alchemy's
  script-upload path is shown to preserve `ctx.access`. Alchemy is not a
  connecta dependency or a second deployment template.
- **`execute_code` source intake (#576).** Programs over 64 KiB of UTF-8
  source fail before executor admission. The host recovers one fenced async
  arrow even when prose surrounds it, a default-exported arrow, or a named
  async function declaration, so Node and Workers receive the same program.
- **Eight tools, and instructions that follow the mode.** `tools/list` adds
  `resume_execution` everywhere. With resumable writes on, the MCP
  instructions say programs may write and pause, the `execute_code`
  description advertises the write budget and drops `safety: "readOnly"` from
  its search example (a program looking for a write would not find it), and
  the `usage` skill gains the pause, resume, and unknown-outcome guidance;
  without them, the instructions and description read as they did in 0.25.
- **The operator UI's "needs approval" badge reads "asks for approval"**, and
  the tool legend says a program pauses for `resume_execution` while a direct
  call crosses `call_destructive_tool`.
- **A program's clock and randomness are pinned (code mode `P6`).**
  `Date.now()`, `new Date()`, and `Date()` inside `execute_code` return the
  instant the run started and do not advance, and `Math.random()` is an sfc32
  stream seeded per run from the host's CSPRNG; on a Dynamic Worker,
  `crypto.getRandomValues`, `crypto.randomUUID`, and `performance.now()` follow
  the same pin. The replacements are locked like `Error`. Resumable writes
  (#565) replay a paused program from the top, and a program that branched on
  a moving clock or an unseeded draw could not be replayed; pinning every run
  means none behaves differently for having paused. A program that timed its
  own work now measures zero — `diagnostics: true` measures from the host.

### Fixed

- **Request admission recovers after missing Worker cleanup (#595).** An
  admitted `/mcp` request now has a configurable total lifetime, five minutes
  by default, covering auth, tools, and response delivery. Its own timer aborts
  live work, including connector calls. If workerd ends it without running
  JavaScript cleanup, the next request or a queued request's timer reclaims
  only the expired permit. An orphaned queued request cannot strand its next
  permit indefinitely, and late cleanup cannot release a successor's permit.
  The Worker example enables `enable_request_signal` for prompt live disconnect
  cleanup.

- **Legacy MCP handshake close (#572).** A client that leaves while the older
  protocol handshake is still initializing no longer leaves the SDK's
  `notifications/initialized` promise rejected without a handler. Successful
  handshakes still send the notification.

- **Operator notices no longer render downstream error text**
  ([#568](https://github.com/zackbart/connecta/issues/568)). The OAuth
  connect/disconnect notice and the credential Test result showed whatever the
  server sent back, and that text can come from a token endpoint's error body or
  a provider's refusal, either of which can quote the secret it was sent. Each
  notice now says a fixed sentence chosen by outcome, with the fix prompt for
  that outcome, and the page never renders a route's words there even if an
  older server sends them. The routes log the downstream's text instead — a
  failed OAuth action or credential test at `warn`, a passing test's message at
  `info` — and never record it in activity. A `CredentialTestResult.message` is
  now log-only, and a Test refused because nothing usable is stored carries the
  same `credential_required` or `credential_mismatch` problem the Connections
  page shows.

- **Compact schemas group an array's union element.** The `compact` format,
  the default for `search_tools` and `connecta.search`, rendered an array of a
  union as `{ op: "replace" } | { op: "append" }[]`, which reads as one
  operation or an array of the other; Linear `save_issue`'s `patch` was one
  such array. A union, intersection, enum, or type list used as an array
  element, a tuple's rest included, now renders parenthesized, as
  `({ op: "replace" } | { op: "append" })[]`, matching the `typescript`
  format. The renderer records which shapes it rendered at operator level
  rather than rescanning its text, so a pipe in a literal, a constraint, or
  property prose adds no parentheses, and every other shape renders byte for
  byte as before (#569).

- **A catalog refresh whose connector ignores abort held every later reader.**
  A refresh flight lived until its connector settled, so a `listTools` that
  ignored its signal kept the flight open until the catalog was invalidated,
  and every reader that joined it timed out in turn while the connector stayed
  unlisted. A flight is now bounded by its owner's deadline, or by the default
  30-second probe timeout for an owner with none. Past it, readers still
  waiting and readers arriving later make a fresh attempt, and a late result
  from the abandoned flight is neither cached nor persisted, so it cannot
  overwrite the fresh one. Abandonment logs a warning
  ([#570](https://github.com/zackbart/connecta/issues/570)).
- **A joined catalog read ended on its starter's deadline.** Readers of one
  catalog in a request share one read, and that read ran under whichever
  reader started it. A short-deadline `connecta.call` that started it failed a
  concurrent `connecta.search` with the call's timeout, and a search cancelled
  by its client cancelled a read others were still waiting on. The shared read
  now carries its own signal and the probe timeout. Each reader waits under its
  own deadline and cancellation, one that leaves fails alone, and the read is
  cancelled only when every reader has gone. It is still one downstream read
  per connector per request. The registry's cross-request refresh no longer
  hands its owner's cancellation to joiners, which make a fresh attempt instead
  ([#571](https://github.com/zackbart/connecta/issues/571)).

## 0.25.0 — 2026-09-23

The Effect core is the release. Admission, deadlines, invocation,
`execute_code`, discovery, the registry, remote MCP connections, OAuth refresh,
and the request pipeline now run on Effect v4 behind the same Promise API:
connectors, `createConnecta`, and every shipped declaration name no Effect
type, and no connector code changes. The rewrite paid for itself in lifetimes —
about a dozen bugs where a permit, a lease, or a wait outlived the request that
owned it, each listed under Fixed — and the release also seals downstream OAuth
state, stops treating a dead refresh grant as an outage, and bounds results
below what clients cut off. What breaks: `effect` is a new hard dependency,
pinned to exactly `4.0.0-rc.117` (about 53 MB installed, +44 KB gzip on the
root bundle, about +20 ms of Worker cold start); `calls.maxResultBytes`
defaults to 24,000 instead of 50,000, and a truncated result now leads with its
notice; `get_result` pages are a header line plus raw text, with `maxBytes`
clamped to the cap; with `encryptedCredentialVault()`, OAuth tokens are sealed
the first time they are read, so rolling back to 0.24 means authorizing every
OAuth connector again; `/ui/connectors/<id>` no longer returns `message`; the
OAuth callback page names a classified reason instead of echoing the
provider's; an OAuth URL a downstream advertises off its configured origin must
be HTTPS on a public host; and `npm run check` now needs Chromium. A deployment
can ignore the rest: every new surface is optional or defaulted
(`KVStorage.compareAndSet`, `CredentialVault.seal`/`open`,
`execute.watchdogMs`, the `typescript` schema format), no existing option
changes meaning (the result cap changes only its default), and results stashed
by 0.24 keep paging until they expire.

### Added

- **`KVStorage.compareAndSet(key, expected, next, { ttlSeconds })`.** An
  optional atomic claim: `expected: null` means absent (an expired entry
  counts), `next: null` deletes, and a write takes a TTL exactly as `set` does.
  Memory and file storage provide it — the file store atomically under its
  lock, persisted across reopen, and rolled back when the write cannot be
  persisted — and the namespaced views core hands connectors forward it only
  when the store underneath has it. The Worker example gains a D1-backed
  `KVStorage` with compare-and-set and TTL (`examples/worker/src/d1-storage.ts`,
  its schema in the example README, a commented `STORAGE_DB` binding). The
  Cloudflare KV adapter declares none, because eventually consistent storage
  cannot keep that promise. Nothing requires it; downstream OAuth uses it where
  it exists.
- **`CredentialVault.seal` / `open`.** Optional members for sealing values that
  are not credentials. `encryptedCredentialVault()` implements them with the
  vault's AES-GCM key, binding the connector id, the owner, and the physical
  storage key (which carries the authorization epoch) into the authenticated
  data, so ciphertext copied to another connector, principal, or epoch does not
  open. A vault without them draws one startup warning per OAuth connector.
- **`execute.watchdogMs`.** A ceiling on how long connecta waits for an
  executor to settle, enforced outside the sandbox: 120,000 ms by default,
  above both executors' own deadlines, with an invalid value falling back like
  its sibling keys. A run still unsettled at the ceiling ends as a
  non-retryable `executor_failed` calling the sandbox unresponsive, and its
  admission lease is released. See code mode `L3`.
- **TypeScript signatures in discovery.** `includeSchemas: "typescript"` on
  `search_tools` and `connecta.search`, and `format: "typescript"` on
  `connecta.describe`, replace both schema fields with one `signature` — the
  function `connecta.call` resolves to, such as
  `(args: { team: string }) => Promise<unknown>` — for an agent to read, never
  to run; programs stay JavaScript. It rides the compact renderer's walk and
  budgets, and an observed output opens with `/* observed, not declared */`.
  The default stays `compact`: agents in the eval never chose `typescript`, even
  when nudged.
- **The operator page says what each tool may do and how to fix what is
  wrong.** Every tool carries the path core enforces for it — "runs in
  programs" for an explicitly read-only tool, "needs approval" for everything
  that crosses `call_destructive_tool`. Every failure the page shows offers
  "Copy fix prompt", fixed text chosen by a server-classified problem and the
  configured connector id, with no parameter an error message, token, or URL
  could travel through. The endpoint block offers Claude Code, Codex, and
  `mcpServers` JSON setup for `/mcp` and for each `/mcp/<pool>` the viewer's
  grant admits; none carries a token.
- **An eval harness, for contributors.** `eval/` drives a deployment only
  through its public surface: `eval:agent` runs headless Claude Code against six
  stateful fake MCP servers and grades the fakes' final state and call ledger,
  never the agent's prose; `eval:smoke` boots the Node template and the Worker
  example; `eval:perf` measures the root Worker bundle and request latency;
  `eval:report` renders a comparison against the baselines in
  `eval/baselines/`. None of it runs in `npm run check` or ships in the
  tarball.

### Changed

- **The core runs on Effect.** Each converted module keeps its exported class
  or function exactly and runs an Effect program behind it; one runner,
  `src/runtime/run.ts`, is the only place a fiber starts, and it rethrows
  connecta's own error classes and a caller's abort reason unchanged.
  `documentation/architecture.md` describes the shape and the two workerd rules
  it had to learn. `effect` is a runtime dependency at one exact version, never
  a range — the version Alchemy pins, so a deployment using both resolves one
  copy — and an upgrade is its own release. The cost, against 0.24.4: the root
  entry 235,346 → 279,526 B gzip, the Worker example 263,949 → 314,336 B, each
  provider about +36 KB, `./ui` +39 KB, `./activity` +32 KB, and about 53 MB
  on disk (`effect` has no dependencies of its own). Effect Schema and
  `HttpApi` were measured and not used; `zod` stays for the meta-tool inputs.
- **Truncated results lead with their handle, under client cutoffs.** Claude
  Code (2.1.280) swaps any MCP result over 50,000 characters for a spill-file
  pointer and a 2,000-character preview, and past twice
  `MAX_MCP_OUTPUT_TOKENS` rejects it with no content at all. The old layout, a
  50,000-byte preview with the `get_result` notice at the tail, crossed that
  line every time: agents never saw the handle, and two of three models re-ran
  a billable export three times to look again. A `call_tool` or
  `call_destructive_tool` result over its cap now opens with a one-line JSON
  notice (`resultId`, `totalBytes`, `hint`, `nextAction`), then the preview;
  the default `calls.maxResultBytes` drops to 24,000 bytes so notice plus
  preview stays under 25,000; a lone text block is measured, previewed, and
  paged as its text rather than a JSON-escaped content envelope; and a call not
  explicitly read-only says the write already ran and must not be repeated.
  Per-connector overrides and validation are unchanged, and a deployment whose
  clients take more can raise the cap. A result between 24,000 and 50,000
  bytes that used to arrive whole now pages.
- **A truncated read offers a program before paging.** The notice on an
  explicitly read-only call now says: to find something specific, repeat the
  read inside `execute_code` with `connecta.call` and filter or search it
  there; to read it in full, page with `get_result`. It used to name paging
  alone, and once the handle was visible the eval's Haiku paged a 185 KB CI
  log 24,000 bytes at a time, skipped ranges or stopped after two pages, and
  named the flaky test near the top in all three trials. With the new hint it
  reduced the log in a program and found the real failure in three of three,
  at about a third of the cost per trial. A write's notice is unchanged, since
  repeating a write is what it forbids, and `nextAction` is still the page
  handle for both.
- **`get_result` pages are raw text.** A page is one text block: a JSON header
  (`resultId`, `offset`, `bytes`, `totalBytes`, `hasMore`, `nextAction`), a
  newline, then the page as stored, where it used to be
  `{ offset, nextOffset?, totalBytes, text }` with every quote and newline in
  the page escaped a second time. `maxBytes` is an upper bound clamped to the
  inline cap of the call that stashed the result, recorded in the stash entry;
  a larger request is answered, not refused, because agents that could finally
  see the handle asked for 50,000-byte pages and Claude Code rejected every
  answer. Entries stashed before the cap was recorded page at the deployment
  cap.
- **Connector status text stays in the server log.** A status message can quote
  a downstream error body, and that body can quote the secret it rejected, so
  `/ui/connectors/<id>` no longer returns `message` and the page shows fixed
  copy for a classified `problem` instead. The raw text is logged as
  `[connecta] connector "<id>" operator status <state>: <message>`, at warn for
  failures and info for `auth_required`.
- **The OAuth callback page names a closed reason** — `denied`,
  `provider_error`, `invalid_callback`, `handoff_failed`, or `exchange_failed` —
  instead of echoing the provider's `error` parameter or the exchange error,
  which goes to the operator log. An expired callback reads as
  `invalid_callback`, so refusals stay indistinguishable.
- **Faster requests.** Each `/mcp` request builds a fresh `McpServer`, and zod
  re-rendered all seven meta-tool input schemas for every one — about 65% of
  `tools/list` CPU. They are now derived once and memoized; `tools/list`
  bodies are byte-identical. On the eval's Node deployment, p50 against 0.24.4:
  `tools/list` 1.43 → 0.68 ms, `call_tool` 2.95 → 1.34 ms, `execute_code`
  4.94 → 3.45 ms.
- **The tarball ships only declarations an export reaches.** The build prunes
  every `.d.ts` file no `exports` target reaches — about thirty,
  `src/runtime/` included — and `npm run check:declarations` fails if a shipped
  declaration names an Effect type or is left orphaned. Nothing importable
  changed; those paths were never a supported import.
- **`npm run check` needs Chromium.** It runs the operator UI's browser suite
  after vitest (`npm run test:browser:install` once per machine; `npm pack`
  runs `check` too), then `check:declarations` and `check:bundle`, which caps
  every entry's gzip size against `scripts/bundle-budget.json`. CI and publish
  install Chromium first.
- RevenueCat's product store-state plan family and targeting-rule tools arrive
  classified instead of failing closed; the five tools RevenueCat deprecated
  keep their verdicts, and the usage guide routes store changes through the
  plan workflow (#560).

### Fixed

- **Downstream OAuth state at rest.** A `remoteMcp()` OAuth connector's tokens,
  registered client secret, and PKCE verifier were written to storage as
  plaintext JSON beside vault-encrypted credentials. With a vault that has
  `seal`/`open` they are now sealed on write, and plaintext left by an older
  release is resealed where it lies on first read, conditional on nothing
  having changed it meanwhile. A value that does not open reads as absent:
  `auth_required`, with a warning. Without a vault, stored bytes are
  unchanged.
- **Dead refresh grants.** A refused refresh — any 4xx but 408, 425, or 429,
  or a 2xx carrying an OAuth error such as GitHub's `bad_refresh_token` — was
  reported as a generic failure and the dead token sent again, while an outage
  the SDK could not parse was reported as needing consent. A refusal now ends
  as `auth_required` with the refused tokens deleted, so the next
  `authorize_connector` reaches consent; a 5xx, 408, 425, 429, or network
  failure is a retryable `unavailable` (or `rate_limited`, with `retryAfterMs`
  from `Retry-After`), the grant is kept, and a passive call writes no consent
  URL. Every request joined on the refresh gets the same verdict.
- **A refused refresh token could be redeemed twice.** A request that owned a
  refresh and was cancelled while deleting the refused grant released its
  joiners early, so a request arriving meanwhile sent the refused token again.
  Deleting it also no longer overwrites a consent that lands between the read
  and the delete, where the store has `compareAndSet`.
- **OAuth URLs a downstream advertises.** Connecta fetched the authorization
  servers, token endpoints, and registration endpoints a remote server's
  metadata names from the host, so a compromised downstream could aim a Node or
  Docker deployment at `169.254.169.254` or its LAN. A URL off the connector's
  configured origin must now be HTTPS on a host that is not private by syntax,
  and a refused one is never requested; it fails as a non-retryable
  `connector_call_failed` naming only the host. A loopback-configured connector
  may still learn loopback URLs. DNS rebinding is out of scope, as the auth
  guide says.
- **Admission permits and leases that outlived their caller.**
  - An `/mcp` request that stalled after admission — in inbound auth, a pool
    grant, or a tool handler that ignores cancellation — kept its permit after
    its client left. On Workers, where such a request is cancelled as hung, the
    permit leaked for the isolate's life.
  - `execute_code` awaited its executor with no outer bound. A wedged Dynamic
    Worker never fired its in-isolate deadline, so the run held its code-pool
    lease forever; two of those filled the default pool and every later
    program queued behind them. `execute.watchdogMs` ends that wait.
  - An admitting executor whose `acquire()` ignored the signal held a cancelled
    request until it granted a lease.
- **Work that outlived a cancelled request.** `connecta.search` and
  `connecta.describe` kept loading catalogs after their run was cancelled, and
  one in flight held the program until its probe deadline; `search_tools`
  probes ran on after their caller left; operator activity pages kept looking
  up labels from the identity provider after the reader had gone; and legacy
  `/mcp` requests never closed their `McpServer`.
- **Call admission on Workers.** Handing a permit to a queued call read the
  waiter's abort signal from inside the releasing request, which workerd
  refuses: the releasing call reported `connector_call_failed` despite
  succeeding, and the waiter stranded until its deadline.
- **Remote MCP connections.** A call waiting on a connect could resume after
  teardown, a forced re-authorization, or a credential rotation had cleared the
  client, and fail with "Cannot read properties of null (reading 'callTool')".
  And a transport whose close never settled held the connection's teardown
  forever, hanging direct callers such as the credential Test action; closing a
  session and the transport are now bounded to a second each.
- **A stale catalog persisted after invalidation.** Evicting a personal
  registry while its catalog refresh was in flight let a replacement for the
  same principal invalidate the catalog, and the evicted refresh then persisted
  the pre-change listing again. Eviction now skips a registry with a refresh or
  catalog write in flight.
- **QuickJS shutdown.** A child that ignored SIGTERM outlived `close()`, which
  stopped waiting after a second; it now gets SIGKILL. `close()` also waits for
  children recycled before it, not only its own.
- **Operator routes.** A credential PUT read its whole body before the
  20,000-character check; reading now stops past 60,000 bytes with the same
  413. An OAuth disconnect that rejected with no reason reported 204.
- A program ending in `};` failed on QuickJS with `SyntaxError: expecting ')'`,
  because both executors evaluate a program inside parentheses; on a Dynamic
  Worker it failed the same way or, with a comment after it, quietly returned
  `undefined`. `execute_code` now drops semicolons that trail the arrow
  expression, with whitespace and comments after them, before either executor
  sees the program. Anything else stays as written, so `async () => 1; 2` is
  still more than one expression (code mode `P1`).
- A scoped `connecta.search` whose probe timed out named `search_tools` in
  `queryAnalysis.catalogError`, a tool a program cannot call.
- Recovery text for a missing or rejected static credential sent operators and
  agents to a `/credentials` page that no longer exists; it now points at
  `authorize_connector` for recovery options and at the connection in the
  operator UI (#551).
- Compact schema rendering accumulated every member's text of an oversized
  composite before checking it against the byte budget — megabytes of
  transient text for a wide schema with long descriptions. It now stops
  consuming members once the budget cannot be met; output within budget is
  unchanged (#558).

## 0.24.4 — 2026-09-17

The operator UI is the release. Its connections page is now a summary line and
one row per connector instead of a wall of expanded cards, and the stylesheet
behind it resolves through design tokens a deployment can set with the new
`branding.theme`. Nothing a deployment configures today changes meaning, no
storage format moved, and the page shows exactly what it showed before under
the same gates — an operator who has the page bookmarked will find it reads
differently, and that is the whole of the upgrade. The documentation cut to
four guides lands here too, along with one execution-path fix.

### Added

- **`branding.theme`.** Five tokens — `accent`, `radius`, `fontFamily`,
  `monoFamily`, and `colorScheme` — set on `operatorUi({ branding })`. Every
  other color on the operator page is mixed from those, so setting one accent
  themes the page rather than leaving half of it on the defaults. Light and
  dark are the same tokens and follow the operator's OS setting unless
  `colorScheme` pins one. Each token is gated the way the branding URLs already
  were: a hex color, a CSS length, a plain font-family list, one of
  `system`/`light`/`dark`. A rejected value takes the default and gets named in
  a startup warning. The gates are narrow because these values land in a
  `:root` block on the page, where anything unvalidated would be CSS injection.

### Changed

- **The operator UI reads as a dashboard.** The connections page opens with one
  summary line — connected, anything needing authorization, anything
  unavailable, tools available — and then one row per connector: status dot,
  name, auth scope, tool count, state. What used to be stacked in every card at
  once (the description, the permission line, OAuth actions, the credential
  panel, diagnostics, drift, and the tool list) is now behind a row an operator
  expands, so a deployment with twenty connectors is a screen instead of a
  scroll. Nothing about what the page may show or do changed: same payload,
  same gates, and the drift panel still refuses to render a tool name or a
  schema (#554).
- **The documentation is four guides.** `documentation/` now ships
  `architecture.md`, `meta-tools.md`, `code-mode.md`, and `auth.md`. The
  operations, upgrading, connector, provider, admission, storage, and operator
  UI guides are removed; the rationale source comments used to defer to them
  for now lives in those comments, and the provider conventions H1–H14 and
  P1–P13 are defined in `test/provider-conventions.test.ts`. Each release's
  opening paragraph here is the upgrade guidance. `records/` and `eval/` are
  removed with the `load:admission` script and the CI job that served them. The
  template and Worker example keep their `AGENTS.md`, which now points at this
  changelog for upgrades (#552, #553).

### Fixed

- **`get_result` paging cost.** A stashed result is stored as base64 chunks
  under one key each — 48 KiB of text per chunk, wider for a result over
  roughly 1.5 MB so the key and write count stays bounded — and a page reads
  and decodes only the chunks it covers. Paging a large result no longer reads
  the whole stash — let alone re-encodes it — once per page, so cost tracks the
  page rather than the total. Offsets, `nextOffset`, `totalBytes`, and
  character-boundary alignment are unchanged, and entries stashed in the
  previous formats stay readable for the rest of their 15-minute TTL (#540).

## 0.24.3 — 2026-09-16

A bug-fix release from a full audit of the execution path, invocation, catalog
rendering, downstream OAuth, and the route table, plus the one MCP 2026-07-28
requirement the previous inventory had missed. Two changes can be felt by a
deployment: `/mcp` now validates the browser `Origin` header, so a browser MCP
client hosted on an origin other than `publicUrl` or loopback needs
`allowedOrigins`; and the overload and shutdown JSON-RPC error codes moved
from `-32001`/`-32002` to `-31001`/`-31002`. Everything else is a fix a
deployment can take without action. No storage format changed, but
`fileStorage` now refuses a second process on the same state file, which a
deployment sharing one file between two processes was never safe doing.

### Added

- **`allowedOrigins`.** `/mcp` and every `/mcp/<pool>` path refuse a
  disallowed `Origin` with a fixed 403 before redirects, admission, auth, or
  preflight, as the Streamable HTTP transport requires against DNS rebinding.
  The default admits the `publicUrl` origin and HTTP(S) loopback at any port;
  a list replaces the default; `"*"` keeps unrestricted CORS. Clients that
  send no `Origin` are unaffected. Allowed preflight now returns 204 without
  admission or auth and echoes valid requested `mcp-param-*` header names.
- **Host-owned refresh recovery.** A valid token response is a consumed
  refresh token. When the request that owned a refresh is cancelled,
  redirected to authorization, or invalidated before the SDK saves the
  response, the coordinator persists the rotation itself, holds contenders
  behind the pending-mutation marker until that write lands, and hands them
  the saved rotation. A retired refresh token is never redeemed twice, and two
  deterministic waves of eight overlapping scopes pin one grant per wave
  (#526).
- Downstream JSON-RPC `-32602` refusals map to `invalid_args`, and 4xx
  responses with a JSON message keep that message, bounded, without inferring
  retryability from prose. 429 stays `rate_limited` and 408 becomes `timeout`.
- `Retry-After` accepts the HTTP-date form as well as delta-seconds.
- Personal connectors admit calls through their principal registry's own
  budget instead of sharing one root budget; shutdown closes both, and
  eviction never discards a live budget.
- `records/mcp-2026-07-28.md` gains rows for Origin validation, deterministic
  `tools/list` order, the bearer challenge, SEP-2243 parameter headers, and
  trace propagation, and corrects the stale extensions row.
- **Bounded `get_result` stash.** `results.maxStashBytes` (default 8 MiB)
  and `results.maxStashEntries` (default 64) bound the paging stash per
  runtime, with accounting that reserves capacity before concurrent writes
  finish and reclaims expired entries before reuse. A refused stash keeps the
  call successful with its preview and the paging-unavailable notice.
- **Byte-range paging.** Stashed results are stored as a byte-addressable
  envelope, so `get_result` decodes only the requested page instead of
  re-encoding the whole result on every call. Entries stashed before the
  upgrade still page until their TTL expires.
- **Identity-partitioned results.** The stash partition derives from any
  authenticated subject or principal, no longer only from providers that
  declare `activityActorNamespace`. Open deployments share one partition.
- **Sanitized `unavailable` detail.** Unreachable downstreams may carry
  `details.host` (origin only) and `details.code` (a closed allowlist of
  network errnos, or `timeout`) so an outage is distinguishable from a typo
  without leaking a path, query, or credential. Activity stays payload-free.
- **`fileStorage` writer lock.** A second instance or process opening the
  same state file fails at construction naming the holder. The lock is
  heartbeat-based, so a container restart that reuses a pid cannot wedge a
  deployment, and each write uses a unique temp file. The returned store now
  has `close()`.
- **Logs survive every executor failure.** QuickJS streams console entries
  to the parent, so a program that is cancelled, killed at the deadline,
  crashed, or lost to an IPC failure still returns what it printed.

### Changed

- `/health` no longer names connectors: drift reports are keyed by a truncated
  SHA-256 of the connector id and downstream admission is summed without ids.
  `connecta doctor` keeps its stale-allowlist signal.
- Overload and shutdown JSON-RPC codes are `-31001` and `-31002`, outside the
  reserved range, per the specification's allocation policy.
- `connecta.search` and `connecta.describe` spend the same host-call budget as
  `connecta.call`; only `connecta.emit` is exempt (L4, M7).
- One per-call deadline now covers catalog resolution, admission, and the
  connector call, so a hung connector fails with a catchable `timeout` instead
  of consuming the whole execution wall clock.
- Compact describe caps each shape at 8,192 UTF-8 bytes and sets
  `inputSchemaTruncated` / `outputSchemaTruncated`; use `format: "json"` for
  the exact schema.
- Top-level discovery measures the complete tool result, both copies and JSON
  escaping, against the 256,000-byte ceiling.
- Downstream `isError` text is bounded at 512 UTF-8 bytes, and error framing
  fits the call's result cap in both result modes.
- Open deployments warn whenever any connector is configured, since `api()`
  headers can carry secrets without declaring credential hooks.

### Fixed

- **A long downstream error could leak the sandbox's per-run secret to guest
  code and let a program forge a typed failure.** The QuickJS bridge sliced a
  rejected host call at 4,000 characters, which clipped the authenticated
  failure frame mid-JSON. Details are bounded before framing, the bridge
  refuses an oversized frame whole, the prelude hides a malformed frame, and
  the raw transport lives in a private closure so guest code cannot swap
  `Error` or reach the bridge.
- **A completed destructive call was reported as a retryable failure when the
  `get_result` stash write failed.** The truncated preview is returned with a
  paging-unavailable notice, activity records success, and
  `result_processing_failed` is never retryable.
- **The OAuth refresh gate wedged permanently** when a token fetch succeeded
  but the SDK's save never ran, answering 503 to every later refresh in the
  isolate until a forced reauthorization.
- **Compact schema rendering went quartic on `allOf`-of-`$ref` schemas.** A
  3.5 KB downstream schema took over four seconds of synchronous CPU, and the
  describe path produced a 1.9 MB string from 1.8 KB. Rendering now spends a
  shared 2,000-visit budget with memoized `$ref` expansion.
- `call_tool` in MCP result mode returned `{"content":[]}` for a downstream
  result carrying only `structuredContent`; a text block is now synthesized,
  and a `null` structured value survives unwrapping.
- In-program `connecta.search` returned `offset: null` and an empty page for a
  non-numeric offset, and threw a raw `TypeError` for a non-string query; both
  are `invalid_args`.
- Caller-authored text in `get_result`, `authorize_connector`, `skills`, and
  `search_tools` refusals is bounded; a `connector` over 512 bytes is
  `invalid_args`. A failed stash read is a typed `unavailable`.
- Legacy `mcp-session-id` DELETE now runs on credential rotation, generation
  change, disconnect, and abandoned connects, not only on scope close.
- Pool names outside `[a-z0-9_-]` fell through to a generic 404 without CORS
  or authentication; every `/mcp/` suffix now reaches the identical pool 404
  after auth.
- The absent-grant warning set was unbounded and keyed by caller-derivable
  text; it is capped at 1,024 entries.
- `requiredInputKeys` could name keys the schema did not declare.
- Validation error detail embedded whole enums; drift digests recursed without
  a depth bound; refresh token responses were read without a byte ceiling;
  credential revision races could loop without bound.
- Containment matching for escaped failures ignores messages under eight
  characters, and a QuickJS host-result reply that cannot be serialized settles
  the call instead of hanging until the wall deadline.
- Every `connecta.call` attempt spends one host call on entry, so unknown
  addresses cannot loop for free; the escaped-failure list keeps the most
  recent 64; an empty terminal error string is a failure, not a success.
- The compact renderer renders `prefixItems` as a tuple, marks
  `dependentSchemas` and `if`/`then`/`else` shapes conditional with the
  truncation flag, and resolves `$dynamicRef` like `$ref`.
- The guarded transport's no-body-stream path enforces the byte ceiling on
  `text()` and `json()`.
- The pool-name timing oracle is accepted and documented; `authorize_connector`
  honoring tool-level grants is documented and pinned.

## 0.24.2 — 2026-09-16

`connectorAccess` can now grant individual tools, and a deployment can declare
named pools served at `/mcp/<pool>`. Nothing changes for a deployment that
returns `"all"` or connector ids and declares no pools.

### Added

- **Named tool pools at `/mcp/<pool>`.** `ConnectaConfig.pools` declares a
  slice of connector ids and exact `connector.tool` addresses plus a `grant`
  predicate over the authenticated identity, denied by default. The endpoint
  serves the pool intersected with the identity's `connectorAccess`, so it can
  only narrow. An undeclared name, a refusing grant, and a throwing grant are
  one identical 404. Misdeclared pools refuse to boot. Clerk's 401 challenge
  and protected-resource metadata follow the pool path so OAuth discovery
  matches the URL the client used. Ethos records the decision.

- **Tool-level grants in `identity.connectorAccess`.** Entries may be a
  connector id (every tool) or an exact `connector.tool` address (that tool
  only); grants are additive. The scoped registry view filters below the
  catalog service, so `search_tools`, `call_tool`,
  `call_destructive_tool`, a program's `connecta.search` and `connecta.call`,
  and the connection UI all see the same list, and an ungranted tool fails as
  `unknown_tool` exactly like an absent one. There is no wildcard: a remote
  catalog that drifts cannot widen a grant. An address the catalog lacks is
  unreachable and warned once per isolate. An unparseable entry refuses the
  request with 403 rather than failing open.

## 0.24.1 — 2026-09-08

A small additive release for deployments whose providers run long: two
optional `execute.*` settings and a log line for failed calls. Nothing breaks
and nothing needs migrating; a deployment that sets neither option behaves as
it did on 0.24.0.

### Added

- `execute.maxHostCalls` and `execute.hostCallTimeoutMs` configure the
  `execute_code` host-call budget and per-call deadline, previously fixed at
  20 calls and 15 seconds. The tool description advertises the configured
  values. Analytics providers such as Mixpanel routinely need 15 to 35 seconds
  for funnel and experiment queries.
- A `warn` log line for every failed connector call, carrying the connector,
  tool, source, error code, attempts, duration, and a bounded downstream
  message. Activity rows remain payload-free; the log is where the reason goes.

## 0.24.0 — 2026-09-07

Deployments now select UI, encrypted credentials, activity history, and inbound
auth through explicit module imports. Core keeps discovery, execution,
invocation, and enforcement together. This breaks configuration and removes
Connecta-issued client tokens; migrate those clients before upgrading. Shared
and personal auth management now require explicit permissions. Existing vault
and OAuth state need no format migration. See the
[detailed migration guide](./documentation/upgrading.md#0240-optional-modules)
for before-and-after configuration, team and personal deployment examples,
client migration, and verification.

### Added

- Optional `operatorUi`, `encryptedCredentialVault`, and `activityHistory`
  factories behind `/ui`, `/credentials`, and `/activity`, with contracts in core.
- Separate config-derived `credentialAdministration` and `personalConnection`
  permissions, both denied by default; `activityAccess` controls history reads.
- Explicit `logger: "silent"`, independent of activity recording.

### Changed

- Move configured bearer authentication to `/auth/bearer`. Remove Connecta-issued
  tokens and their management routes; old records remain inert in storage.
- Move root branding into UI options, replace `credentials` with `vault`, and
  construct activity through its factory. Removed configuration fails at startup.
- Put credential and OAuth controls inside Connections; remove separate
  Credentials and Tokens tabs. Show the current user's effective permissions.
- Keep optional implementations outside the root import graph. Omitted modules
  contribute no runtime work or UI routes; OAuth callbacks remain in core.

### Fixed

- Return the configured connection list without awaiting provider checks, then
  load bounded connection details independently. Auth action feedback no longer
  waits for an unrelated catalog reload.
- Start OAuth only through explicit authorized actions, never status reads.
- Return unavailable credential recovery when no UI or vault is mounted, and
  complete UI-free OAuth without a dead return link.

## 0.23.0 — 2026-09-07

This release removes server-owned program views, connector HTTP routes, and
three convenience APIs. It also exposes configured account titles during
discovery and clarifies schema inspection and dependent calls.
Programs use canonical tool addresses and JavaScript promises; callers own
retry timing. Stored programs using shortcut globals, `connecta.batch`, or
`connecta.ui` need migration. Direct calls must omit `maxRetries`. Deployments
using none of these need no configuration or storage changes. The seven tools,
operator pages, credentials, and emitted media remain. Cloudflare Global API
Key authentication and multi-field credentials remain supported.

### Added

- Optional `investigate` guidance for purchase verification, experiments, and
  customer or deployment investigations. It explains account selection,
  evidence requirements, and when to stop with an unresolved gap (#527).
- Bounded configured account titles in the initial connector inventory and
  program search results, without provider calls or changes to ranking (#527).

### Changed

- Remove connector `handleRequest` routes. Stale declarations fail at
  construction; custom routes belong to the existing deployment fetch handler.
- Remove MCP Apps rendering, its HTML shell, resource handlers, extension
  declaration, and tool UI metadata. Clients render returned data.
- Remove connector shortcut globals and their sanitization and collision rules.
  Programs call the canonical address through `connecta.call`.
- Remove `connecta.batch`. Use `Promise.all` or `Promise.allSettled` under the
  same host-call and connector admission limits.
- Remove automatic retries and backoff timing from direct calls. Failures keep
  their classification and provider retry hint. Direct-call schemas reject
  unknown arguments, including the removed `maxRetries` option.
- Clarify JSON schema inspection, provider result shapes, and promise failures.
  Keep discovery and calls together when schemas suffice; allow a small sample
  for unfamiliar results before continuing in another program (#527).

### Fixed

- Remove the stale CI invocation of the retired evaluation `audit` script.
  The benchmark self-tests remain in CI; whole-agent comparisons run locally.

## 0.22.3 — 2026-09-03

This patch carries OAuth discovery across the browser redirect. It matters for
downstream MCP servers whose authentication challenge names a protected-resource
metadata URL outside the RFC 9728 default path, including Cloudflare Access
Managed OAuth. Existing grants and connectors using the default path require no
configuration or storage migration.

### Fixed

- **Non-default OAuth discovery survives callbacks.** The KV OAuth provider now
  persists the SDK's discovery state in the authorization generation, restores
  it in the callback's fresh request scope, and deletes it through discovery,
  all-credential, and generation cleanup. A callback therefore exchanges its
  code against the same validated authorization-server issuer that registered
  the client instead of invalidating that client after rediscovery (#523).

## 0.22.2 — 2026-09-01

This patch makes the maintained-provider release check credential-free and
adds explicit official-MCP alternatives beside the existing Cloudflare,
Notion, and Vercel API connections. Existing declarations still select the
hand-written API interface by default. Linear, Mixpanel, RevenueCat, and Stripe
remain MCP-only, and deployments that do not select a new interface need no
configuration or credential change.

### Added

- **Selectable API and MCP interfaces.** Cloudflare, Notion, and Vercel accept
  `surface: "mcp"` for their official hosted server while preserving the API
  default. Each MCP wrapper supplies release-reviewed safety classifications,
  keeps unknown tools fail-closed, and leaves provider descriptions and input
  and output schemas untouched.
- **Credential-free provider validation.** `npm run providers:check` compares
  every maintained provider with official public evidence: touched OpenAPI
  operations for the three hand-written interfaces, and endpoint, OAuth, and
  documented tool inventories for the seven hosted interfaces. It reads no
  provider credential and generates no runtime tool.

### Changed

- **Public evidence replaces authenticated drift setup.** The lower-level
  `drift:check` command now defaults to the same specification and documentation
  checks; the credential helper and `--hosted` mode are removed. Live
  `tools/list` responses remain authoritative for MCP schemas.
- **Hosted safety manifests refreshed.** Stripe and RevenueCat classifications
  now cover their current official tool references. Vercel URL fetching is
  approval-gated because an application GET route is not guaranteed to be
  observational.

### Fixed

- **Reviewed Vercel event drift.** Build-log projection accepts the expanded
  deployment-event variants, including events without a published timestamp,
  and the touched-endpoint digest records the reviewed contract (#520).
- **Schema ownership stays intact.** Deterministic coverage now proves the
  safety wrapper preserves each provider description, input schema, and output
  schema by reference instead of substituting a vendored definition (#521).

## 0.22.1 — 2026-08-31

This patch adds a maintained Vercel connection over the public REST API. It is
a new opt-in provider subpath: existing imports, connector declarations,
credentials, and deployment behavior do not change. Deployments that do not
import the Vercel provider can ignore this release.

### Added

- **Maintained Vercel REST connection.** `@zackbart/connecta/providers/vercel`
  ships 18 projected project, deployment, log, domain, environment-variable,
  and lifecycle tools plus separate GET, JSON-mutation, and upload hatches. It
  uses one operator-managed access token, defaults account calls to an optional
  team, never decrypts environment values in named reads, and adds no Vercel
  SDK dependency.

## 0.22.0 — 2026-08-31

This release lets one deployment serve several authenticated people without
becoming an account system. Connector visibility comes from deployment config,
and downstream auth may be shared across the tenant or isolated per human.
Existing connectors stay shared, every visible connector stays visible, and
every interactive human stays an operator unless the deployment opts into the
new identity rules. A signed-in human may manage authentication for every
connector their code-derived view includes; operator status separately controls
tokens and global activity. Worker deployments also gain the complete Managed
OAuth callback allowlist in the shipped example and agent instructions. The
one upgrade seam is deliberate: in-flight `get_result` ids created by a named
caller do not cross into the new subject partition, so finish paging them
before deployment. Single-user deployments need no identity configuration,
and non-Worker deployments can ignore the callback-policy change.

### Added

- **Identity-derived connector views.** `identity.connectorAccess` selects
  declared connector ids from the authenticated actor, subject, and principal.
  The view reaches discovery, direct and program calls, status, catalogs,
  observed output shapes, and paged results. Unknown ids and resolver failures
  fail closed.
- **Shared and personal connector auth.** `authScope: "personal"` partitions
  connector storage, encrypted credentials, OAuth state and tokens, catalogs,
  and runtime observations by a hashed principal identity. Interactive members
  manage auth for every visible connector: their own partition for personal
  auth, or the deployment-wide grant for shared auth. `identity.operatorAccess`
  reserves deployment access tokens and global activity for configured
  operators.
- **Principal-bound access tokens and OAuth callbacks.** A new connecta access
  token retains its creator's principal without gaining operator rights.
  Personal OAuth handoffs bind a hash of state to the initiating principal for
  15 minutes before the public callback can exchange a code.

### Changed

- **Result pages follow authenticated subjects.** `get_result` storage is now
  partitioned for every namespaced subject, including existing Clerk, Access,
  and connecta-token callers. In-flight result ids created before upgrading do
  not cross that storage boundary; finish paging them before deployment when
  that matters.
- **Worker Managed OAuth setup.** The Worker guide, source comment, upgrade
  guide, and local `AGENTS.md` require Claude's fixed callback plus ChatGPT's
  stable and callback-id forms in
  `dynamic_client_registration.allowed_uris`.
- **One tenant, several people.** The ethos now refuses a connecta-owned account
  model while allowing externally authenticated principals, config-derived
  connector visibility, and personal downstream credentials inside one tenant.
- **Reviewed Cloudflare deletion contract.** Cloudflare removed a spurious
  required empty request body from Worker script deletion. Connecta already
  sent no body, so only the reviewed endpoint digest changes (#517).

## 0.21.2 — 2026-08-31

This patch closes two runtime isolation gaps: concurrent request scopes now
share one downstream OAuth refresh inside a connector runtime, and QuickJS
children no longer inherit the deployment process environment. Existing
deployments need no configuration or storage migration. OAuth deployments get
the refresh fix automatically; Node deployments using QuickJS get the tighter
child boundary automatically. Deployments using neither path can ignore this
release.

### Changed

- **Empty QuickJS child environments.** The Node process hosting the QuickJS
  guest runtime starts with an explicit empty environment, so deployment
  credentials and Node startup configuration such as `NODE_OPTIONS` never
  cross the child-process boundary (#515).

### Fixed

- **One rotating-token redemption per runtime.** Concurrent request scopes for
  one OAuth connector generation share the owner's refresh result or bounded
  failure instead of independently redeeming the same refresh token. The gate
  remains request-safe across follower and owner cancellation, storage
  failures, force reauthorization, and issuer-generation changes (#514).
- **Late and byte-identical refresh races.** Generation-scoped mutation and
  success identities close token-save TOCTOU and complete-flight ABA windows,
  including authorization servers that preserve the refresh token or return
  byte-identical credentials. The guarantee is deliberately runtime-local;
  `KVStorage` still has no cross-isolate compare-and-set primitive (#514).

## 0.21.1 — 2026-08-30

This patch aligns the handwritten Cloudflare and Notion contracts and the four
hosted-provider manifests with their current catalogs. Existing deployments
need no configuration or storage migration. Cloudflare programs that depend on
provider fields outside the maintained `get_zone_setting` or
`get_worker_settings` projections should pass `raw: true`. Stripe's server has
retired three dedicated tool names, so programs that hardcoded them must search
the current catalog and use the generic API tools or `stripe_analytics`.

### Added

- **Current Cloudflare jurisdictions.** All eight R2 bucket tools accept the
  `us` jurisdiction alongside `default`, `eu`, and `fedramp`. KV namespace
  creation accepts its separate `eu`, `fedramp`, and `us` set and preserves
  jurisdiction on namespace reads (#498, #499).
- **Current hosted-provider classifications.** Linear's workspace, template,
  and issue-sharing tools join its plan-aware reviewed superset. RevenueCat's
  refund-request preferences are read-only, and Mixpanel's metadata fill is a
  destructive Lexicon update (#512).

### Changed

- **Useful Cloudflare result schemas.** All 48 named tools now declare their
  maintained output keys. Zone settings and Worker settings project stable
  camel-case fields by default and expose the provider response through
  `raw: true`; rulesets, deployments, KV bulk operations, R2 CORS, and Pages
  reuse named schemas instead of an empty object contract (#488).
- **Stripe's current eleven tools.** Account listing, account-management links,
  and analytics replace the retired account-info, refund, and report tools.
  The integration planner and analytics are additive writes because their tool
  boundaries can create provider-side guide or query-run state (#512).

### Fixed

- Worker settings retain VPC binding identity and observability fields,
  rulesets retain origin-range metadata, and zone setting ids include
  Cloudflare's current WebMCP settings (#500, #501, #502, #503).
- Notion preserves every documented `verification.does_not_equal` value, and
  Cloudflare's recorded KV bulk and zone-setting specifications match the
  current published documents (#504, #509).
- Mixpanel records the current schemas for all 64 classified tools, including
  the three experiment contracts that changed since the prior review (#512).

## 0.21.0 — 2026-08-28

Cloudflare Access becomes the canonical interactive-auth path for Worker
deployments. It authenticates both MCP clients and human operators before the
Worker runs, while connecta consumes only the trusted runtime identity. Clerk
is unchanged and remains supported: existing deployments can add Access,
verify the edge cutover, and remove Clerk later, with no storage migration or
token conversion. Node deployments can ignore this release beyond the version
pin.

### Added

- **Direct Worker Access auth.** `cloudflareAccessAuth()` ships from
  `@zackbart/connecta/auth/cloudflare-access` with no dependency and no JWT
  verifier. Human `ctx.access` identities may use MCP and operator routes;
  service-token identities may use MCP but cannot mutate operator state. Since
  Cloudflare exposes no user identity for a service token, its Access
  application audience is the shared activity subject. The same suite runs
  under Node and workerd (#506).
- **Ambient operator sessions.** The operator shell selects Cloudflare Access
  when the current invocation carries it, sends no browser-readable token, and
  signs out through Cloudflare. A co-configured Clerk provider remains the
  shell before Access is attached and the rollback path after it is detached
  (#506).
- **Access-aware doctor.** `connecta doctor` accepts
  `CF_ACCESS_CLIENT_ID`/`CF_ACCESS_CLIENT_SECRET` and sends the pair to health
  and MCP requests. A partial pair fails before network access (#506).

### Changed

- **Cold reads stay in code mode.** One known canonical address still uses
  `call_tool`, while an unknown-address read now starts with one
  `execute_code` program and keeps discovery results off the model-facing
  route. The current-version benchmark is reset to four deterministic
  whole-agent cases covering both routes, exact provider semantics, private
  pagination, forwarding bytes, tokens, and latency.
- **Worker deployment path.** The shipped Worker example uses Access and
  Managed OAuth through a Worker-level `worker` destination, carries a local
  `access.dev` identity, and documents service tokens for unattended callers.
  A hostname-only Access application gates the URL but does not supply
  `ctx.access`. The Clerk shape stays beside the provider as the reversible
  migration seam. Static connecta and operator-issued bearers remain supported
  by core but are not standalone credentials through a whole-Worker Access
  gate (#506).
- **Operator capability is vendor-neutral.** Inbound auth providers now declare
  interactive-operator capability explicitly, and runtime context reaches
  their authorization hook as an optional third argument. Existing custom
  providers with the two-argument hook remain source-compatible (#506).

## 0.20.0 — 2026-08-26

This release removes the two side languages that had grown around the seven
tools: direct-call field projection and live reads from program-rendered HTML.
Agents now shape data in JavaScript, page a genuinely large direct result with
`get_result`, and render a display-only view. Configuration becomes strict at
the same boundary, so a typo fails at startup instead of surviving as inert
deployment state. Existing deployments using current documented options need
only bump the pin and reconcile generation B; callers that send `fields`,
programs that bind UI reads, and JavaScript deployments carrying retired or
misspelled options must migrate. The implementation stack deletes 2,866 lines
and adds 1,063 before these release notes, while preserving exactly seven MCP
tools and the Node and Worker deployment shapes.

### Changed

- **One data-shaping language.** `call_tool` and `call_destructive_tool` no
  longer advertise or accept `fields`; the path resolver, schema walker,
  projection recovery records, guidance, and tests are gone. `execute_code`
  remains the projection surface, while `get_result` still pages oversized
  direct reads byte-exactly. The 21-scenario current-version audit passes, fixed
  tool definitions fall from 1,625 to 1,587 tokens, and a deterministic
  52,396-byte document succeeds 3/3 through `call_tool` then `get_result`
  (#482).
- **Display-only program UI.** `connecta.ui(html)` keeps success-only Apps
  delivery, sandboxing, one shared rich-output budget, executor parity, and the
  compact mirrored return. Its read manifest, host-call bridge, and second
  argument are removed. All seven tools explicitly remain model-only, and only
  `execute_code` advertises the cache-busted v3 display resource, so neither a
  current nor cached shell can call Connecta tools (#484).
- **Strict configuration.** `createConnecta` rejects unknown own options at
  every closed configuration path without reading or quoting their values.
  Each closed schema is compile-time exhaustive against its public type;
  connector, auth, storage, activity-store, logger, deployment-metadata, and
  executor implementations remain open leaves (#485).
- **Smaller package and tests.** Generated operator assets publish explicit
  95-byte string declarations instead of embedding about 95 KB of literals,
  with byte-identical runtime output and a packed-package size guard (#486).
  The remaining copied UI credential and meta-tool fixtures are shared without
  changing any test or assertion count, removing another 127 repository lines
  (#479).

### Removed

- The direct-call `fields` projection option and its dot/array path language.
- Program UI read bindings, `connecta.read`, and the Apps-to-host tool-call
  bridge.

### Declined with evidence

- Discovery filtering did not ship: its sealed qualification retained complete
  scenario coverage but missed top-1, recall, default-page recall, and negative
  false-positive gates. The holdout cases were not inspected or tuned (#481).
- Lean object-result text did not ship: Codex and Claude read ordinary
  structured values, but Claude's error route took extra recovery actions and
  Cursor was unavailable for the required matrix. The compatibility JSON copy
  remains (#483).

## 0.19.0 — 2026-08-25

This release is a smaller, simpler package with no behavioral change for a
deployment. A deployment can ignore everything here. The one packaging change
is to maintainer history: six finished design records now live in the repository
at their GitHub URLs instead of shipping in the npm package, cutting 91 KB from
the package. The constitution is a fifth of its former size and keeps the same
decisions. The core shrank from 28,756 to 27,417 lines and the tests from 42,341
to 40,375 before the final pure-suite splits, which put 198 lines back — a
copied preamble the next pass moves into a fixture (#479). Two dead paths
finally left with the rest: write-only health accessors on `RegistryView`,
residue from #179, and the v1 persisted-catalog reader, unreachable since
2026-07-28.

### Changed

- **Providers.** Every Cloudflare tool is built through `cfTool()` and
  `compact()`, so the repeated schema headers, scope properties, and
  conditional-spread projections are written once; the paged-list, delete-ack,
  and passthrough handlers are shared while every tool keeps its own literal
  name, description, annotations, and schemas; the authentication `Symbol` is
  gone because the scheme is fixed per connector (#465, #467). Cloudflare and
  Notion share one Retry-After parser and one guarded JSON accessor, and
  `callCloudflareContent` still classifies an unreadable error body by status
  (#468). The hosted providers' comment blocks point at their guides instead of
  restating them, and `api()` omits undefined options once (#463).
- **Core.** Internal option types accept `undefined`, so `createConnecta` and
  the registration helpers forward configuration directly (#462). One deadline,
  sleep, and message helper serve the whole call path; `invocation.ts` lost its
  hand-rolled controller, timer, and listener choreography with Retry-After,
  per-phase timing, and health exclusion unchanged (#466). The catalog,
  execution, remote-MCP, and operator-data paths share their failure envelopes,
  close helpers, and result shapers (#472).
- **Package and docs.** Six finished design records moved to
  [`records/`](https://github.com/zackbart/connecta/tree/main/records), outside
  the published files, and packed-link validation folded into the documentation
  checker: −1,342 shipped lines, −91 KB (#464). the ethos is the constitution
  again — refusals, invariants, and what this is, at 1,188 words instead of
  3,174, with every decision intact and a word cap replacing the line cap
  (#471).
- **Tests.** Shared fixtures replace 122 hand-rolled connector literals, five
  fake downstream MCP servers, four fake Clerk auths, and the per-suite JSON-RPC
  readers, deferreds, and logger spies (#473, #474, #475); the six
  provider-registry suites are one `describe.each` and the provider error
  mappings are tables (#476); repeated cases are `it.each` tables and the
  duplicated assertion layers are gone (#477); the two largest suites are split
  by subject (#460). Every `it()` and `expect()` that pins behavior survived —
  3,400 fewer lines, no assertion dropped.
- **Declined with numbers**, so nobody re-runs the experiment: a shared bounded
  queue under both admission controllers measured −17 lines for a
  hook-parameterised abstraction (#453); Effect as the core effect system
  measured −4% of the core for +75 KB gzip and a second async paradigm (#470).

### Removed

- The write-only `HealthLog` and its `RegistryView` accessors: `healthFor`,
  `hasObservedSuccess`, `observedSuccessAt`, and `peekTools`. `refreshTools` is
  now private. This was residue from the removed proactive credential-liveness
  design (#179).
- The v1 persisted-catalog reader, unreachable since 2026-07-28. Its fixtures
  now use the v2 manifest-and-chunks format.

## 0.18.3 — 2026-08-25

This change gives code mode memory where downstream MCP catalogs are usually
silent: after a successful call with no declared output schema, Connecta keeps
only the result's field names and broad JSON types and shows that open shape on
later discovery. Nothing breaks, no deployment option changes, and providers
that already declare outputs are untouched. The bounded cache lives only in the
current process or Worker isolate and forgets each shape after 24 hours.
Discovery still never executes a tool, and
the new `outputSchemaSource: "observed"` marker is the warning label that keeps
one or several real results from masquerading as a provider contract.

### Added

- **Passive observed output schemas.** Successful explicitly read-only calls
  whose provider declared no `outputSchema` infer and merge an open
  optional-field schema of names and broad JSON types. The inference retains no
  arguments, scalar values, raw results, code, credentials, or errors. Property
  names may be user-authored. It bounds depth, breadth, names, nodes, definition
  size, and schema bytes; keeps at most 256 runtime entries; ties each entry to
  the exact tool definition; and expires it after 24 hours.
  Search and describe return it with `outputSchemaSource: "observed"`; a
  declared schema always wins. Observation is synchronous, storage-free, and
  unable to fail the call. The design follows new warm-cache evidence and two
  live deployment audits: BePresent had 246/378 tools without output schemas,
  while OneMany's maintained connectors declared all 90 (#442).

### Changed

- Removed the write-only per-connector call health log. Payload-free call
  outcomes remain available through the activity sink.
- Persisted catalog reads now require the version 2 manifest-and-chunks shape;
  version 1 single-value catalogs are ignored and refreshed.

## 0.18.2 — 2026-08-18

This patch closes the gap the RevenueCat rollout exposed on the same day 0.18.1
shipped: a hosted-MCP connection could authenticate with OAuth from the
Connections page or with a header literal baked into the deployment file, but
never with a key an operator pastes on `/credentials` the way every `api()`
connector already can. Now it can. Nothing breaks, no constructor changes, and a
deployment that keeps its static keys in runtime secrets can ignore this release.
Two things are worth reading before adopting the new shape: the operator vault
(`credentials.encryptionKey`) must be configured, and a key pasted with a
wrapped newline is refused before it is framed rather than echoed back by the
runtime that rejects it.

### Added

- **`auth: { type: "credential" }` for `remoteMcp()` and every maintained
  hosted connection.** The connector declares an operator credential slot on
  `/credentials` (label and guidance from the provider, overridable), reads the
  stored value on every request before trusting a cached client, and frames it
  as `Authorization: Bearer <value>` by default — `header` and `scheme` are
  configurable, `scheme: null` sends the value bare, and a scheme ending in
  `Basic` base64-encodes it, which is how Mixpanel's documented
  `Bearer Basic <base64(user:secret)>` is spelled. A missing or empty value is
  `auth_required`, and `authorize_connector` returns the operator handoff to
  `/credentials`; a deployment without a vault warns at construction and answers
  `recovery: "unavailable"` at use. Rotation on `/credentials` takes effect on
  the next call: a SHA-256 digest of the connected value is compared per
  request (including against an in-flight connect) and a differing digest
  closes the old client. The `/credentials` Test action connects with the
  candidate and counts the catalog, and only when an operator presses it — the
  #179 refusal of proactive probing stands, now written into P10. Provider
  defaults: Stripe (requires `mode`, refuses `connectedAccount`), Linear
  (Bearer, per Linear's MCP docs), Mixpanel (`Bearer Basic`, service account),
  RevenueCat (single-project branch, "API v2 secret key") (#439).

### Changed

- **A stored credential never reaches an agent or operator surface, even
  malformed.** The value is refused before framing if it carries a control
  character (the wrapped-newline paste), with a message that names the problem
  and not the value; behind that, any error whose message or `cause` chain
  quotes the raw or framed value is replaced whole rather than redacted. Both
  layers are tested independently (#439).

- **Provider conventions P9 and P10 say what is now true.** P9 names both
  headless shapes and requires the framing to match the provider's published
  MCP contract; P10 is retitled to allow an operator-requested credential test
  while forbidding any unasked probe (#439).

- **Linear's headers example uses `Bearer`.** Linear's MCP server documents
  `Authorization: Bearer <token>` for API keys; the bare form is its GraphQL
  convention. Existing `headers` connectors are untouched (#439).

## 0.18.1 — 2026-08-18

This patch is the response to one long investigation run against a live
deployment: a Mixpanel-and-Stripe user-journey reconstruction that rated the
connectors trustworthy and the ceremony too high. Nothing breaks and no
constructor changes. The two maintained guides now say the things that
investigation had to discover the hard way — which questions Insights cannot
answer, when Mixpanel's `false` is an absent property, which Stripe reads must
be projected inside the sandbox and why that is a privacy boundary as much as
a size one, and which fields Stripe search will not filter on. Beside them, a
new maintained RevenueCat connection lands, with the fact that decides its
deployment shape stated up front: a RevenueCat secret key reaches exactly one
project, so several projects are several connectors. A deployment that
constructs none of the three connections can ignore this release entirely.

### Added

- **`revenuecat()` — a maintained RevenueCat hosted-MCP connection** at
  `@zackbart/connecta/providers/revenuecat`. OAuth by default (account-scoped:
  the guide requires `list-projects` first and carries `project_id` into every
  project-scoped call, stopping on ambiguity); an API v2 secret key as the
  headless alternative, which binds the connector to one project — the guide's
  first line names it, and a second project is a second connector with its own
  key. All 95 documented tools are classified from RevenueCat's tools reference
  (50 read-only, 15 additive, 29 destructive); `render-paywall-screenshot`
  carries no access column there and fails closed. Borderline verdicts are
  argued beside the rows they decide: `create-webhook-integration`,
  `grant-customer-entitlement`, and `assign-customer-offering` are destructive
  on consequence, not on verb. RevenueCat publishes six per-domain rate limits
  and one admission rule cannot honestly cover 95 tools, so `callAdmission`
  stays with the operator and the guide states the numbers. The maintainer-run
  drift check accepts `revenuecat` behind `CONNECTA_DRIFT_REVENUECAT_KEY`; no
  schema digests are recorded until a maintainer runs `--record` against a live
  project (#433).

### Changed

- **The Mixpanel guide says what Insights cannot answer.** One analysis is one
  `execute_code` program with one `Get-Query-Schema` fetch; per-user event
  timelines and sequence questions are out of reach through `Run-Query`
  (`Get-User-Replays-Data` covers one user only where session replay is on);
  `false` on a boolean property may be an absent one and must be confirmed with
  `List-Properties` before it becomes a signal; breakdown responses are
  flattened one row per combination inside the program with `$overall`
  dropped. Convention P7 gains the rendering-rule clause this rests on (#430).

- **The Stripe guide names the reads that must be projected and the fields
  search cannot filter.** Any `stripe_api_read` list or `stripe_api_search`
  that returns full objects belongs inside `execute_code`, projected before
  `return` — the reduction keeps customer PII out of the transcript, not only
  bytes. Charges search takes a documented field set with no `payment_intent`;
  follow the PaymentIntent's `latest_charge` instead. The account → search →
  details → read sequence is one program, and decline outcomes are `outcome`,
  `failure_code`, `failure_message` on the charge (#431).

## 0.18.0 — 2026-08-13

This minor release spends fewer tokens before the first call and answers
better when a call goes wrong. The always-loaded MCP instructions and tool
definitions are 44.6% lighter, the `execute_code` description now names the
deployment's configured connector IDs before the first catalog search, and a
failed `connecta.describe` entry carries the same typed recovery as a failed
call. The compatibility change is the floor: Node 22 is now the minimum
supported release, matching the shipped Docker template, and CI runs one job
per pull request against it; the Cloudflare Worker target is unchanged. Stripe
OAuth deployments must drop the connector-wide `mode` — each returned account
now carries its own. An evaluation of erasable TypeScript syntax in
`execute_code` programs ended in a recorded refusal, so portable programs
remain plain JavaScript. A deployment already on Node 22 that lets accounts
carry their Stripe mode needs no configuration change.

### Added

- **`execute_code` now names the deployment's connectors up front.** Its
  description carries a connector inventory derived only from the configured
  registry: canonical IDs in registry order, the executable shortcut when
  sanitization changes the ID, bounded to 256 serialized bytes with an exact
  omitted count. A cold model can scope its first catalog search without
  guessing, and rendering the inventory performs no catalog request and no
  credential access (#416).

- **Failed `connecta.describe` entries are now as repairable as failed calls.**
  Each failed entry carries `errorDetails` beside the preserved human text: the
  invocation path's stable `code` and `retryable`, a route-aware `nextAction`,
  and up to three deterministic nearby canonical addresses when the connector
  is known. Caller-authored addresses are clamped everywhere they echo, so
  hostile input can no longer displace partial results (#417).

### Changed

- **The always-loaded surface got 44.6% lighter.** The MCP instructions and the
  seven tool definitions now carry route selection, the fail-closed read-only
  boundary, and the minimum guest syntax — 6,850 bytes instead of 12,358.
  Selection discipline, runtime differences, worked examples, direct-call
  options, `get_result` rules, the `connecta.ui` reads-binding shape, and
  repair guidance moved into the on-demand `usage` skill, which grew to a
  deliberate 9,000-byte cap and stays byte-identical across deployments.
  Clients that never fetch the skill keep correct routing from the compact
  definitions alone (#418).

- **Node 22 is now the minimum supported Node release.** CI and the published
  engine range now match the Node 22 runtime used by the shipped deployment
  template. The Worker test project continues to cover the other deployment
  target (#422).

- **Stripe OAuth mode now belongs to each returned account.** OAuth-backed
  connectors no longer accept a connector-wide `mode`. Their neutral metadata
  and guide support mixed live and sandbox accounts, require
  `list_available_accounts_or_orgs`, and carry its exact `stripe_context` and
  `livemode` into each account-scoped call. They use the stricter sandbox
  admission ceiling. Header credentials still require one fixed mode, retain
  key-prefix contradiction checks, and keep Stripe Connect behavior (#414).

- **The reviewed Notion writes stay narrow.** Newly published workspace-private
  creation, templates, placement, richer media, locking, and irreversible
  content erasure do not join the maintained surface. They are distinct
  ownership, asynchronous, ordering, file, coordination, or deletion workflows,
  not extra fields on `create_page` or `update_page_properties`. The existing
  request subsets remain valid, and `trash_page` stays isolated and reversible
  (#408, #409).

### Fixed

- **The Node template now declares its one reviewed install script.** npm 11 no
  longer warns that esbuild's install is unreviewed, and npm 12 will not block
  it. The approval is pinned to `esbuild@0.28.2`; the package smoke reads the
  generated lockfile and fails if any resolved dependency has an unapproved
  install script, including a future esbuild version. Local and container
  installs keep the same `tsx` runtime path (#375).

- The documentation gate now ignores `.claude`, whose nested agent worktrees
  are separate historical checkouts rather than source in the current tree.

## 0.17.0 — 2026-08-13

This minor release makes catalog discovery faster and its answers more exact.
Agent reads can use a verified stale catalog while one bounded refresh runs,
guide summaries now read Markdown as prose, compact schemas retain more declared
constraints, array projection distinguishes misses from genuine nulls, and
Mixpanel carries the conditional rules its live tools enforce. One construction
contract tightens: an explicit `usageGuide.summary` over 120 characters now
refuses to boot. Deployments whose summaries fit, or which let Connecta derive
them, need no configuration change. Operator catalog reads retain their blocking
freshness behavior. This release also makes the two code sandboxes' runtime
differences explicit. The shipped
Worker example is already loader-only; deployments that added executor
`bindings`, `modules`, or `globalOutbound` must remove them. Existing portable
`execute_code` programs keep their behavior. Programs can now classify a caught
Connecta failure without parsing its message.

### Changed

- An explicit `usageGuide.summary` longer than 120 characters after whitespace
  normalization now throws during registry construction. Exactly 120 remains
  valid, and a blank explicit summary still falls back to derivation (#392).

- **Agent catalog reads now serve a verified stale entry while they refresh it.**
  Search, describe, and code-mode calls no longer await a downstream listing
  when the runtime already holds a complete catalog inside its stale window.
  The inbound request still causes the refresh; there is no timer, warmup, or
  credential probe. One bounded refresh per connector owns and closes a fresh
  scope, while operator status stays blocking and shows whether the last agent
  read in this runtime was fresh or stale (#396).

### Fixed

- **Caught `execute_code` failures now keep their machine-readable type.**
  Calls, connector shortcuts, discovery, emitted-output and UI validation,
  batch validation, and host-call budgets still throw with the same human
  message, but now expose `code`, `retryable`, and full `details`. Batch entries
  use the same codes. A per-run authenticated frame prevents connector prose or
  guest code from forging the host transport on either executor (#393).

- **`execute_code` now tells the truth about each shipped sandbox.** QuickJS
  has no `fetch`, `process`, timers, `crypto`, or `WebSocket`, and blocks
  imports. Loader-only Dynamic Workers deny outbound fetch, WebSocket,
  `node:net`, and `node:tls`; leave DNS unresolved; expose no environment
  bindings or filesystem/HTTP builtins; but retain local `data:` fetch,
  runtime globals, and a non-contract builtin set that can drift. The example
  pins the required loader-only construction, and agent guidance tells portable
  programs to use none of that Dynamic-only authority (#390).

- **Clerk-authenticated operator pages now wait for ClerkJS before booting.**
  The loader runs before the later inline operator bundle instead of deferring
  until after parsing, so a fresh page no longer mistakes normal script order
  for a network failure. Clerk's major-to-pinned version redirect remains
  supported, and a real loader failure keeps the existing clear error (#403).

- **Stripe's guide now treats connector identity as routing intent, not account
  proof.** One OAuth session may cover several accounts in one organization,
  so agents resolve the intended account through the live tool schema and stop
  when the target or selector is ambiguous. The guide also keeps organization
  accounts separate from the restricted-key-only Stripe Connect path (#404).

- **The no-account-model constitution now matches provider-owned sessions.**
  Connecta still has no account dimension: credentials, storage, admission,
  and health remain connector-scoped. A provider may expose its own account
  scope only through its live schema; metadata never proves identity, and an
  ambiguous target or selector stops instead of becoming a guess (#410).

- **The reviewed Notion page contracts are current again.** Notion added
  create-page template and placement options plus update-page locking,
  template, and erase options. The existing parent, properties, Markdown,
  children, emoji, and trash request subsets remain valid, so this release
  records the two changed endpoint digests without adding the new capabilities.
  Their product decisions remain in #408 and #409.

- **Array field misses now report what happened.** A path that misses every
  element appears in `unmatchedFields` instead of returning a clean array of
  false nulls. A heterogeneous array keeps its positional result and names the
  path in `partialFields`, so genuine downstream nulls remain distinguishable.
  Schema-backed misses keep the same bounded guidance through nested arrays;
  schema-free projections still report their observed misses (#394).
- Derived guide summaries now join a hard-wrapped opening paragraph before
  selecting a complete sentence or shortening at a clause or word boundary.
  Frontmatter, fences, headings, rules, tables, and description fallbacks keep
  their prior roles; multi-line HTML comments are now skipped whole (#392).

- **Compact schemas now carry declared numeric and string constraints.** Search
  and compact describe show numeric bounds, multiples, string length bounds,
  patterns, and formats beside the affected type. Search keeps its 1,024-byte
  schema ceiling and 256-byte node budget: a constraint that does not fit is
  dropped whole, and the existing truncation flag sends the caller to describe
  for the complete shape (#391).

- **Carry Mixpanel's three enforced conditional-input rules in its maintained
  guide.** A live read-only audit confirmed that `Get-Business-Context`,
  `Get-Property-Values`, and `List-Properties` accept shapes in their advertised
  schemas that their implementations reject. Connecta still preserves the
  hosted schemas unchanged; the guide now prevents those rejected calls, the
  vetted manifest records schema digests for all 63 tools, and the provider
  defect is tracked upstream. The maintainer drift check also frames
  Mixpanel's service account as its documented `Bearer Basic` value instead of
  ordinary HTTP Basic (#395).

## 0.16.1 — 2026-08-13

This is the cleanup that follows 0.16.0 out the door: the packaging housekeeping
the pre-release smoke gauntlet turned up, one provider tool Cloudflare
deprecated out from under us, a discovery answer that told a plain lie, and the
upgrade runbook an existing deployment never had. Two things break, both on
Cloudflare and both named here rather than left to the section below:
`list_zone_settings` is gone from the `cloudflare()` named surface, and
Cloudflare's 404 arrives as `not_found` instead of `connector_call_failed`.
Nothing else does — no wire shape changes, no construction contract moves, no
other code reclassified, and the per-setting operations `list_zone_settings`
sat beside are the supported ones and are untouched. A deployment that writes
no `api()` connectors, branches on no error code, and never asked an agent for
a whole zone's settings in one call upgrades without reading further.

Three things are additions rather than repairs, and they are the reason this
release is worth reading rather than just installing: a new
`ConnectorCallErrorCode` member, `not_found`, with a rule for when a connector
may mint it; a `"./package.json"` entry in the `exports` map, so the installed
manifest resolves; and `@cloudflare/codemode` declared as an optional peer at
`^0.4.4 || ^0.5.0`. Strict semver would read those three as a minor, and would
read the two Cloudflare changes above as more than that. This ships as a patch
deliberately: every addition is opt-in at the point a deployment chooses to
read it, and the tool removal and the 404 reclassification ride along in the
same patch on purpose — both are scoped to one provider, both have a stated
replacement, and both carry a version boundary in
[`documentation/upgrading.md`](./documentation/upgrading.md). Holding them for
a minor would mean shipping a release that keeps calling an endpoint its
provider deprecated. The one install-time consequence is spelled out next.

One thing to check before upgrading a Worker: `@cloudflare/codemode` is now a
declared peer, so if your `package.json` holds it at a version outside
`^0.4.4 || ^0.5.0` — a `0.3.x`, or a `0.4` below `0.4.4` — npm stops the
upgrade with an `ERESOLVE` conflict rather than installing. Move it into the
range this release is tested against, or pass `--legacy-peer-deps` if you have
a reason to run outside it. A version already inside the range, and a range
loose enough for npm to pick one that is, both resolve exactly as before.

Alongside it, the upgrade path an existing deployment takes gets written down.
`connecta init` was the golden path for a new deployment and the whole story
for an old one, which is a gap with a shape: `init` refuses to merge into an
existing path — the guard that keeps an initializer from eating a connector
set — so an agent pointed at a deployment two releases behind had to
reconstruct the procedure from release prose written for the maintainer. Both
interesting failures there were silent too. It overwrites the configuration the
deployment exists for, or it "fixes" a construction throw by weakening a
fail-closed default and ships something quieter and wrong.

### Added

- **`not_found`, for a downstream that answered and had nothing to give.** A
  hand-written connector meeting a 404 had exactly one honest code,
  `connector_call_failed`, which also means "the call blew up" — so a program
  inside `execute_code` could not tell a clean absence from a broken connector,
  and a loop over ids had to abort where it should have skipped one. The new
  code earns its place the way every code has to: it changes what the caller
  does next. You do not wait, you do not go to `authorize_connector`, you do
  not repair the arguments — you re-address. It is non-retryable, carries no
  recovery envelope, derives no activity friction class, and is exported from
  the root entry as part of `ConnectorCallErrorCode`.

  The qualifier is the interesting half, and it is now written down in
  [H11](./documentation/provider-conventions.md#h11--errors-are-mapped-to-what-the-caller-does-next):
  map a status to `not_found` only where the provider tells absence apart from
  a permission gap. Cloudflare does — a token that may not touch a resource is
  refused with 401 or 403 — so its 404 is now `not_found` instead of
  `connector_call_failed`. Notion does not: `object_not_found` means both "it
  is gone" and "it was never shared with this integration", so it deliberately
  stays generic with a message that says so. The hosted-MCP proxy path mints
  the code never, because `P1` forbids re-shaping downstream framing and
  provider prose is never parsed to invent a classification (#373).

- **An upgrade runbook for existing deployments.**
  [`documentation/upgrading.md`](./documentation/upgrading.md) is written for
  the agent sitting inside a generated deployment it did not create: read the
  exact pin and the template generation it implies, regenerate that generation
  with `npx @zackbart/connecta@<pin> init` to get a real merge base, three-way
  reconcile the scaffolding against the current template while `src/index.ts`
  stays the deployment's own, cross the version boundaries that break
  construction, and finish where `init` finishes — typecheck, start,
  `connecta doctor`, then a program that exercises the deployment's *own*
  connectors, which doctor deliberately knows nothing about. The migration
  notes are per boundary and derived from this file: the 0.16.0 `api()`
  construction contract (with the one safe answer for an unannotated tool
  written down — `readOnlyHint: false`, which is the routing it already had),
  the `linear()`, `mixpanel()`, and Cloudflare provider changes, redirect
  refusal and the response ceilings, and the fail-closed shipped defaults; then
  0.14's annotation-precedence change, 0.13's rewritten guide summaries, the
  0.11.0 executor requirement, 0.7.0's `verifyState` requirement and
  core-owned routes for the pre-template deployments that still have to cross
  them, and every removed option that throws with its migration. It closes with five refusals, because each is somebody's plausible
  shortcut: no re-init over the top, no weakening a fail-closed default to get
  green, no pinning back, no vendored internals, no second project shape.
  Reachable from the README, from `operations.md`, and — absolutely, because
  that reader has no copy of this repository — from the template's `AGENTS.md`
  (#380).
- **A suite that keeps the guide honest.** `test/upgrade-guide.test.ts` pins
  every claim its reader cannot check: the generated file inventory against
  `templates/node/`, the seven tool names against the CLI's own list, each
  named version boundary against a release that shipped, each removed option
  against the release section that names its issue, the bump target against
  this package's version, and the three places the guide is linked from. A template that gains a file now fails `npm run check` rather than
  leaving an agent to guess which of the two is wrong (#380).
- **`@cloudflare/codemode` is a declared optional peer.** Every Workers
  deployment installs the executor behind `execute_code` by hand, and until now
  the only version range anywhere was a devDependency no consumer can read — a
  fresh install resolved a minor ahead of what this repository tests, silently.
  The manifest now publishes `^0.4.4 || ^0.5.0` for it, optional like
  `@clerk/backend` and `quickjs-emscripten`, so a supported version installs in
  silence and an unsupported one stops the install with something to act on
  instead of becoming skew a Worker discovers in production. It still installs
  with nothing: a default `npm install @zackbart/connecta` pulls no executor,
  and the package smoke proves that, both halves of the range behavior, and
  that the version this repository develops against stays inside the range it
  publishes (#376).

### Changed

- **Cloudflare's 404 is `not_found`.** A deployment branching on
  `connector_call_failed` to detect an unknown zone or account id should read
  `not_found` instead; retryability, the message, and its pointer to
  `list_zones` / `list_accounts` are unchanged (#373).
- `cloudflare()` no longer names a bulk zone-settings read.
  `GET /zones/{zoneId}/settings` and its `PATCH` sibling are published as
  `deprecated: true`, Cloudflare offers no bulk replacement, and the tool that
  wrapped the read projected nothing — it took a zone id and grew the payload
  by wrapping an unpaginated array in a page object. Read one setting with
  `get_zone_setting` and write one with `update_zone_setting`, both on the
  supported `/zones/{zoneId}/settings/{settingId}` operations. An operator who
  still wants the whole set can name the deprecated path explicitly through
  `cloudflare_api_get`. The named surface is 47 tools plus the three escape
  hatches ([#361](https://github.com/zackbart/connecta/issues/361)).
- The Cloudflare touched-endpoint manifest drops the deprecated row with the
  tool, so `npm run drift:check -- --specs` is quiet about zone settings
  because nothing calls the endpoint, not because a maintainer signed off on
  calling it anyway.

### Fixed

- **A search for a connector's own name stops claiming the deployment has no
  such capability.** A connector's `id` — the address prefix an agent already
  holds — and its `title` are displayed, never indexed, so `search_tools({
  query: "inventory" })` against a connector called `inventory` matched no tool
  and was answered with "No matching capability is configured in this
  deployment", which was plainly false. Connector identity stays out of the
  lexical index, because putting it in would move ranking for every query that
  already matches tools; instead an unscoped miss whose terms name configured
  connectors says so, names up to three of them by ID, and sends the caller to
  a scoped browse. A term that matches nothing in the deployment still gets the
  original sentence, unchanged. One `queryAnalysis.guidance` string differs; no
  ranking, result, or field changed (#372).
- **Every relative link in the shipped Markdown resolves for the reader who
  installed the package.** Ten of them pointed at `eval/`, `test/`, `scripts/`,
  and the README hero — repository paths the tarball has never carried and, per
  #346, should not start carrying. The link gate could not see any of them: it
  read only `documentation/` targets, so the whole class was invisible and grew
  with every trim. The policy is now stated once in the operations guide and
  enforced over *every* relative link in packed Markdown: it either resolves
  inside the tarball or it is cited as an absolute
  `https://github.com/zackbart/connecta/blob/main/...` URL, which an outside
  reader can follow and which `check:docs` resolves back to the checkout, so a
  citation still fails when the file it names moves. The ten links were
  rewritten that way, the README hero now loads from
  `raw.githubusercontent.com` and still renders on npmjs.com, and the
  repository reader loses no citation (#378).
- **`@zackbart/connecta/package.json` resolves.** The `exports` map listed
  every code subpath and nothing else, so a bundler plugin, framework build
  step, or version probe reaching for the installed manifest — a thing the
  ecosystem broadly expects to work — got `ERR_PACKAGE_PATH_NOT_EXPORTED`
  instead of the file. The manifest is now exported. It is a data file, so this
  widens the published surface by exactly zero code paths: the root entry's
  Workers purity boundary and the optional-peer subpaths are untouched. The
  package-surface gate now asserts the whole subpath set, manifest included, so
  neither this entry nor an unwanted one can arrive unnoticed (#374).
- **The published-surface rule says what it actually forbids.** `AGENTS.md`
  claimed platform-specific storage adapters live in `examples/`, "not the
  package", while the tarball has always carried `examples/worker` — Cloudflare
  KV and D1 adapters included — because that example is the Workers starting
  template a consumer copies. The invariant was never in danger: nothing under
  `examples/` appears in the `exports` map, so those adapters are reference
  source and not an importable subpath. The wording now draws the line where
  the gates draw it — a platform-bound adapter must not reach `src/` or the
  `exports` map — and says why the example ships, in `AGENTS.md`, the
  operations guide, and the `scripts/check-package.mjs` comment. A new
  assertion in `test/package-surface.test.ts` holds the instruction file and
  the exports map to the same story (#377).

## 0.16.0 — 2026-08-12

This is the agent-efficiency refocus. One release, sixteen merges, and a single
question asked of every tool description, schema, discovery result, and error
message in the package: what does this cost the model that has to read it?
Where operator convenience and agent cost disagreed, the agent-facing contract
won. The work lands on two pillars — excellent curated providers, and a
footgun-free path for everything else — plus an operator boundary that finally
describes the surface it guards, exactly two deployment shapes instead of four,
and an operator UI that is a component app rather than string-built HTML.

What breaks, breaks loudly, and mostly at construction rather than at 2 a.m.
`api()` now requires a `description` and an explicit
`annotations.readOnlyHint` on every tool and refuses an `inputSchema` it cannot
compile; `strictValidation` is gone because fail-closed is the only behavior
left for it to switch. `linear()` requires an explicit `access` mode.
`mixpanel()` no longer declares a call-admission budget. `cloudflare()` checks
an overridden `baseUrl` where it is written. The Cloudflare connection ships 52
named tools instead of 55, having been measured against its own escape hatches
rather than assumed to beat them. And Cloudflare and Notion now refuse a
redirect and cap the response they will read, which is visible only to a
deployment that was downloading something enormous through a tool call. Each
of those has a one-line migration, spelled out below.

A deployment that writes no `api()` connectors and runs none of the five
prebuilt connections can upgrade without editing anything. Nothing in the core
runtime surface moved: the seven meta-tools, the executor contract, the storage
interfaces, the route table, and the wire shapes are where they were. The
tarball is half the size, the guides are all written, and `connecta init` now
produces a project that runs under `docker compose up` without becoming a
second project shape.

`api()` stops being forgiving. A hand-written tool now declares what it does
and whether calling it needs a human, and any `inputSchema` it ships is one
Connecta can actually enforce — all three checked at construction, where a
deployment can still refuse to boot, rather than discovered by an agent at
2 a.m. The warn-once-then-pass-raw-arguments-through behavior behind an
unenforceable schema is gone, and with it the `strictValidation` option that
existed only to turn it off.

That construction contract breaks `api()` authors and nobody else. Migration is
mechanical: give every tool a non-empty `description` and an explicit
`annotations.readOnlyHint` — `true` for a read, `false` for work that should
cross `call_destructive_tool` — then delete `strictValidation`, which is now
the only behavior. A tool that used to ship unannotated becomes
`readOnlyHint: false`, which is exactly the routing it already got.
Hosted-MCP proxies are untouched: `remoteMcp()` relays a downstream's names,
descriptions, schemas, and annotations as they arrive, and an unannotated or
contradictory downstream tool still fails closed onto `call_destructive_tool`.
Connecta infers read-only behavior from nothing, anywhere.

The maintained Cloudflare connection ships the second break. Its named surface
was measured against its own escape hatches instead of being assumed to beat
them, and three tools came out. Every named tool now carries a recorded `keep`,
`prune`, or `improve` verdict backed by per-tool numbers: catalog tokens, rank
in a real `search_tools` call for a representative operator request, whether
classes of argument mistake are refused before the round trip, and whether the
handler projects Cloudflare's object or hands it back whole. The evidence, the
tasks, and the reason for every removal — including the one removed for pair
symmetry rather than for a measured defect — are in
[`eval/current-version/results/issue-350-evidence.md`](./eval/current-version/results/issue-350-evidence.md).
**A deployment that calls `set_r2_cors`, `delete_r2_cors`, or `get_r2_metrics`
has to change.** No capability is lost: `get_r2_cors` still reads a bucket's
policy, and the usage guide now names the replacement routes —
`cloudflare_api_mutate` at
`PUT`/`DELETE /accounts/{accountId}/r2/buckets/{bucketName}/cors`, and
`cloudflare_api_get` at `/accounts/{accountId}/r2/metrics`. Every other
Cloudflare tool, argument, projection, and annotation is unchanged.

All five maintained prebuilt connections have been audited against the written
provider conventions, one report per provider, with a verdict for every
applicable convention. Nineteen misses were found and fixed. Sixteen of them
were a guide, a title, or a schema description failing to say something the
implementation already did correctly — the conventions were mostly not asking
for different behavior, they were asking for the behavior to reach the agent.

Three of them did change behavior, and two of those break a deployment:
`linear()` now requires an `access` mode, and `mixpanel()` no longer declares a
call-admission budget. Both failures are loud — one at construction, one as an
absent ceiling an operator can restore in one option. Everything else is a
smaller catalog, a better summary, and a guide that says what it always meant.

Underneath all of that, the two hand-written providers stopped each keeping
their own copy of the same transport safety machinery. Cloudflare and Notion
now send every request through one guarded transport that owns URL
confinement, redirect refusal, bounded response reads, and network-failure
normalization, and owns no opinion at all about what a status code means.

Consolidating it was not free, and three of the differences are visible from
outside. A 3xx from either provider is refused now rather than followed, which
is what both used to do by default — a redirect is an instruction to re-send
the connector's credential to whatever origin `Location` names, and neither
API has a legitimate one to send. Both providers now cap what they will read,
at 8 MiB for Cloudflare and 4 MiB for Notion, so a `cloudflare_api_get`
downloading an R2 object or a Worker script larger than 8 MiB fails instead of
returning it. And `cloudflare()`'s optional `baseUrl` is checked where it is
written: a non-loopback plain-http origin, URL-embedded credentials, or a
query or fragment throws at construction, so a deployment pointed at an http
proxy stops booting rather than sending it a token.

The repository now models exactly the two deployments it actually has: a Node
one and a Worker one. `connecta init` still copies the same template, but that
template now carries its own `Dockerfile` and `docker-compose.yml`, so the
generated project runs from `npm start` locally and from `docker compose up`
in production without becoming a second project shape. The two near-identical
Node scaffolds that sat beside it — `examples/node` and `examples/docker`, the
latter of which built the Connecta repository rather than a consumer project —
are gone. Existing deployments can ignore all of this; nothing in the package's
runtime surface moved.

The three maintained hosted-MCP connections now notice when the catalog they
were reviewed against moves. Each ships a vetted manifest — the tool names and
classifications a release read, plus schema digests once a release records
them — and compares it with the live listing *inside* a catalog refresh the
deployment already asked for. Nothing new is requested: no scheduled job, no
background poll, no credential probe, which is the boundary that keeps this
from being the proactive liveness checking connecta removed. What comes out is
four counts — unclassified additions, names no longer served, explicit
annotation conflicts, schema changes — on connector status, on `/health`, and
in `connecta doctor`, plus one payload-free activity event per change in those
counts for stores that implement the new optional `recordCatalogDrift`. The
observation is per runtime and is not persisted, so status, `/health`, and
doctor answer for the isolate or process that served the refresh — an empty
report means that runtime has observed nothing, and the activity event is the
durable half. A deployment can ignore all of it: an unclassified tool already
failed closed onto `call_destructive_tool` before anyone counted it.

The other half of that story is a command, not a surface. `npm run drift:check`
is maintainer tooling — it ships nowhere, runs on a laptop before a release, and
answers the question the runtime counts deliberately cannot: *which* tool moved.
It diffs each hosted-MCP catalog against the same vetted manifest the connector
classifies from, using the maintainer's own credential, and it compares the
handful of endpoints Cloudflare and Notion actually call against those
providers' published OpenAPI documents — reporting a gone path, a gone method, a
new deprecation, or a changed contract, and ignoring the two thousand operations
connecta never touches. No credential goes near CI, nothing is scheduled,
nothing files itself, and a published specification is drift evidence only: it
never generates a tool and never becomes a runtime input.

Both deployment shapes now carry the operator feature set the operator pages
were built for. A fresh `connecta init` used to produce a deployment with a
Credentials page and no vault, a Tokens page and no issuance, and an Activity
page with nothing behind it — pages for things that deployment could not do.
The Node template now ships sign-in, vault, tokens, and activity as four
clearly-marked commented blocks in `src/index.ts`, each one an environment
variable and an uncommented block away, plus a deployment-owned
`src/file-activity.ts` that is compiled rather than commented. The Worker
example wires the first three outright and comments the fourth, which needs a
D1 database nobody can create for you. Existing deployments can ignore this
entirely: nothing in the package's runtime surface moved, and both READMEs
walk through the enablement.

Finally, the tarball is half of what it was, and nothing that left it was
reachable. `exports` resolves only into `dist/`, so the packed `src/` was
never imported by anything — it was there to back the source and declaration
maps, and all three went together. Out with them, and out with the 230 KB
README hero image, which npmjs.com renders from the repository anyway. An
install unpacks to 1.8 MB instead of 3.8 MB. The code, the types, the CLI, the
template, the Worker example, and every guide are exactly where they were —
and there are four more guides than there were mid-release, because the four
stubs `check:package` had been excluding got written instead.

Which is the quiet half of this release. The five prebuilt connections used to
encode five sets of private judgment about what a good provider surface looks
like; that judgment is now two written convention sets, H1–H14 for hand-written
`api()` surfaces and P1–P13 for `remoteMcp()` proxies, each rule carrying its
reason and the agent cost it reduces. The placeholder guides in
`documentation/` — which covered, with some irony, the load-bearing subsystems,
while the newest features had the best docs — are written against the code as
it is, and none is left. And the ethos bullet that promised
"observable, never administrable" was retired for one that is true: operator
routes manage authentication material for capabilities declared in deployment
configuration, and a suite now snapshots every declared structure and demands
it back byte-identical after each operator mutation.

### Added

- **Two written provider convention sets.**
  [`documentation/provider-conventions.md`](./documentation/provider-conventions.md)
  states H1–H14 for hand-written `api()` surfaces, where Connecta owns every
  name, schema, projection, and error, and P1–P13 for `remoteMcp()` proxies,
  where the downstream owns the catalog and Connecta owns the endpoint,
  credential, classification, guide, and budget. Every convention carries its
  rule, its reason, and which of the four agent costs it reduces — discovery
  tokens, wrong-tool selection, argument retries, result size — and names the
  budgets at which the surface itself starts dropping characters: 160 for a
  tool description in search, 240 in describe, 1,024 bytes per compact schema,
  120 for a guide summary. A description longer than its budget is written for
  nobody (#339).
- **The core subsystem guides, written.** `architecture.md`,
  `request-admission.md`, `call-admission.md`, and `operations.md` were
  identical seven-line placeholders pointing at git history; they now describe
  the code as it is — the two lifetimes, the ordered route table and why each position is
  behavior rather than taste, the import-graph purity rule and what it actually
  prevents, both admission pools and why `/mcp` admits before it authenticates,
  and the connector-partitioned downstream policy. `operations.md` also carries
  the test map AGENTS.md had been deferring since the docs restructure: all 61
  suites plus the two browser specs, with each Node-only suite's reason for not
  running in workerd, so "this suite exists" and "this suite is justified" are
  one lookup. `connector-guides.md` gains the general authoring half #339 left
  open, including the `required` flag in full. With no stubs left, the four
  `!documentation/…` negations in `files` went too (#348).
- **A maintainer-run provider drift check.** `npm run drift:check` diffs the
  live Linear, Stripe, and Mixpanel catalogs against their vetted manifests by
  name — added, no longer served, annotation conflicts, and schema changes — and
  cross-checks its totals against the runtime `detectCatalogDrift()`, because
  two readings of one manifest that disagree mean one of them is lying. Its
  second half compares committed touched-endpoint manifests
  (`scripts/drift/cloudflare-endpoints.json`, `scripts/drift/notion-endpoints.json`:
  method, path, reviewed spec revision, reviewed deprecation, contract digest)
  with each provider's published OpenAPI document, and `--record` refreshes
  them. Deprecation is reported as a transition in either direction, so a
  reviewed one stops being news. A missing credential, an unreachable
  specification, or a `--provider` the selected half does not check stops the
  run and says which one.
  Written up in
  [`documentation/provider-conventions.md`](./documentation/provider-conventions.md#the-maintainer-run-drift-check)
  (#351).
- **Hosted-provider drift detection at refresh.** Linear, Stripe, and Mixpanel
  each ship a vetted manifest and compare it with the live catalog while
  serving a refresh that was going to happen anyway. `ConnectorStatus` gains
  `catalogDrift` (four counts and the time they were observed), `/health` gains
  the same per connector, `connecta doctor` reports it without failing on it,
  and `ActivitySink` gains an optional `recordCatalogDrift` that receives one
  payload-free event per change in the counts. Both read surfaces report what
  the answering runtime observed — the observation is isolate-local, not
  persisted — and both project the counts rather than echo the connector seam.
  The policy is written up in
  [`documentation/provider-conventions.md`](./documentation/provider-conventions.md#the-runtime-drift-policy)
  (#343).
- **The Node template is Docker-ready.** `Dockerfile`, `docker-compose.yml`,
  and `.dockerignore` ship with `connecta init`. The image installs
  `@zackbart/connecta` from the registry like any other consumer, runs as the
  non-root `node` user with state on a named volume, probes the always-open
  `/health` route, and keeps Node in the foreground so `compose down` stops it
  promptly. `PUBLIC_URL` and `CONNECTA_STATE_FILE` now configure the generated
  `src/index.ts`, which is what makes one source serve both run paths (#344).
- **The package smoke exercises the generated container.** `check:package`
  builds and runs the initialized deployment through Compose and points
  `connecta doctor` at it; it fails rather than skips when Docker is missing
  in CI (#344).
- **A deterministic named-surface measurement lane.**
  `npm --prefix eval/current-version run report:cloudflare-surface` measures the
  maintained Cloudflare connection one tool at a time and writes a JSON and
  Markdown artifact. It needs no model, no network, and no credential: the real
  constructor, schemas, validation path, handlers, and catalog service run, and
  only `fetch` is a probe that records the request (#350).
- **Five provider audit reports** in
  [`records/provider-audit.md`](https://github.com/zackbart/connecta/blob/main/records/provider-audit.md), with
  a verdict per convention, the fix for every miss, and every accepted
  exception recorded with its argument (#342).
- **A convention test over the shipped surface.**
  `test/provider-conventions.test.ts` walks both `api()` providers on every run
  and enforces the mechanically checkable bar — naming, description budgets,
  closed schemas described at every depth, compact-render budgets, declared
  outputs, structured guides, and credential tests — so a convention met once
  stays met. The one accepted gap, the undescribed name/value members of
  Cloudflare's escape-hatch request parts, is listed by path in the suite with
  its argument rather than left for a shallower check to miss (#342).
- **Guide coverage the schemas cannot carry.** Stripe and Mixpanel guides now
  name their id-resolution rules, say the hosted catalog is not a fixed set, and
  give the `auth_required` → `authorize_connector` recovery route. Notion's
  guide states that it deliberately has no raw-REST escape hatch (#342).
- **A guarded fetch transport for hand-written connectors.** One factory
  supplies the machinery every `api()` HTTP surface was re-deriving: strict
  base-origin and path confinement checked after URL normalization, encoded
  query and JSON body construction, `ctx.signal` propagation, a required
  response-byte ceiling enforced while reading, a flat refusal to follow a
  redirect or to let a request header shadow an authentication one, and an
  unreachable provider normalized to a retryable `unavailable`. Authentication
  and status interpretation stay in provider callbacks — the helper never
  guesses what a 403 means. Cloudflare and Notion both run on it; it is held
  internal this release rather than exported, and
  [`documentation/connectors.md`](./documentation/connectors.md#the-guarded-fetch-transport)
  records why (#341).
- **The operator feature set in both deployment shapes.** The Node template
  gains commented, documented configuration for Clerk operator sign-in, the
  credential vault, access-token issuance, and payload-free activity, the four
  environment variables they read (passed through Compose and defaulted in the
  Dockerfile so the container works the moment a block is uncommented), and
  `src/file-activity.ts` — a deployment-owned `ActivityStore` that appends one
  JSON line per call and rewrites the log back down to the newest 5,000 once it
  runs a slack window past that, repairing a torn trailing line on the way in
  rather than appending onto it. The Worker example wires the credential vault
  to a new `CREDENTIAL_ENCRYPTION_KEY` secret beside the Clerk and access-token
  configuration it already had, and carries the D1 activity wiring and its
  binding as commented lines rather than as README-only instructions. Both
  READMEs walk through enabling each half — including the part neither vault
  can supply, a connector that declares a `credential` slot, which is what puts
  the Credentials page in the nav — and both say why `connecta doctor` reports
  none of it: doctor holds a bearer, and a client key does not get to learn a
  deployment's configuration topology (#345).

### Changed

- **The operator boundary is stated as authentication material.** "Observable,
  never administrable" had stopped describing the surface — operator routes
  rotate credentials, issue and revoke access tokens, and drive downstream
  OAuth, each under its own accepted decision. The ethos bullet, the invariant,
  and a new decisions row now say the true thing: operator routes may manage
  authentication material for capabilities *declared* in deployment
  configuration, and may never change the connector set, the declared tool
  catalog or annotations, requested OAuth scopes, admission policy,
  authorization rules, or caller tool scope. The word "declared" is doing work
  twice over — a broader-scoped replacement token widens downstream reach and
  no browser page can honestly promise otherwise, and a remote MCP server's
  catalog is discovered rather than declared, so storing a credential can take
  an `mcp()` connector from no tools to N. That is discovery arriving, which is
  exactly why those routes call `invalidateStored()`.
  `test/operator-boundary.test.ts` snapshots every declared structure, drives
  each operator mutation route against both a static and a re-listing
  connector, and requires the snapshot back byte-identical; a second case
  proves the snapshot can fail. No runtime behavior changed (#338).
- **The operator UI is a component app.** The hand-written DOM layer is gone,
  replaced by a small Preact app compiled by the same esbuild step and inlined
  into a shell that is now a mount point rather than a page. Nothing builds
  HTML from strings any more, so the escaping every rendered value used to
  depend on is structural; the served markup is identical on all four pages and
  still carries no operator data. Credential, token, and OAuth flows gained
  deliberate loading, error, empty, and success states — a failed save keeps
  the form and what was typed in it, a failed list offers a retry, and an empty
  collection says what would fill it. Each connector card also reads the drift
  the last catalog refresh saw (#343) as four category counts, with `clean`,
  `warning`, and "not observed in this runtime" kept as three distinct answers
  — no tool name, schema, or payload rides that panel. Preact rides in as a
  `devDependency` inlined into the committed bundle and never reaches a
  deployment's dependency tree (#347).

- **`api()` enforces its construction contract.** Every tool requires a
  non-empty `description` and an explicit boolean `annotations.readOnlyHint`;
  a missing or non-boolean classification throws with the address that needs
  fixing. The classification is never inferred from a tool name, description,
  schema, HTTP method, or the other annotations (#340).
- **An unenforceable `inputSchema` fails at construction.** A schema the
  validator cannot compile throws when the connector is built, whether or not
  `validateArgs` is on — opting out of enforcement is not opting out of the
  schema being real. A schema that only reveals itself on first use, such as an
  unresolvable `$ref`, now fails that call as non-retryable `invalid_args`
  instead of forwarding raw arguments to the handler (#340).
- **`linear()` requires `access`.** There is no safe default between Linear's
  two endpoints: `"read-write"` hands out writes nobody asked for, and
  `"read-only"` breaks a writing deployment at Linear, at runtime, where no
  agent can repair it. Construction now throws naming both options. Add
  `access: "read-write"` to keep an existing deployment's behavior (#342).
- **`mixpanel()` declares no call-admission budget.** The old hardcoded 600
  calls per hour transcribed a limit Mixpanel meters *per user*, which a
  per-runtime counter cannot approximate in either direction. Supply
  `callAdmission` explicitly if the account needs a ceiling, as Linear already
  did (#342).
- **`mixpanel()` titles itself by region.** The default title is now
  `Mixpanel (us)`, `(eu)`, or `(in)`, and the guide opens with the residency,
  because a project lives in exactly one and search never shows a description.
  An unknown region throws at construction (#342).
- **Provider guides are structured everywhere.** All five declare an explicit
  `summary` instead of leaning on the guide's first line, which was truncating
  the routing fact at 120 characters on three of them (#342).
- **Smaller discovery payloads.** Over-budget tool descriptions
  (`cloudflare_api_get`, `cloudflare_api_mutate`, `create_dns_record`, Notion's
  `search`) were trimmed to the 240-character describe budget, and shared
  property descriptions were cut so `cloudflare_api_upload` and
  `query_data_source` render inside the 1,024-byte compact budget instead of
  degrading and costing a describe round trip (#342).
- **Cloudflare and Notion never follow a redirect.** Both used `fetch`'s
  default `redirect: "follow"` and now send `redirect: "manual"`; a 3xx fails
  as non-retryable `connector_call_failed` instead of re-sending the
  connector's credential to whatever origin the `Location` names (#341).
- **Cloudflare and Notion bound the response they will read.** 8 MiB and
  4 MiB respectively, enforced against a declared `Content-Length` before the
  first byte and again while the body streams. Both are ceilings on absurdity
  rather than quotas — anything near them was already past whatever
  `maxResultBytes` the deployment set — but a `cloudflare_api_get` reading an
  R2 object or Worker script past 8 MiB now fails as non-retryable instead of
  returning it (#341).
- **`cloudflare()` checks its `baseUrl` at construction.** A non-loopback
  plain-http origin, URL-embedded credentials, or a query or fragment throws
  where the connector is written rather than on the first call. A deployment
  overriding `baseUrl` with an http proxy must move it to https or bind it to
  loopback; the default Cloudflare base is unaffected (#341).

### Fixed

- **`connecta doctor` names the sandbox that actually ran the program.** It
  printed "QuickJS executed" at every deployment it had ever checked, including
  the Worker example, whose sandbox is a Dynamic Worker — the one field the
  Worker README says doctor confirms, reported wrong. The deployment now says
  what its executor is: `/health` carries the configured executor's name when
  it has one (an explicit `name`, else a class-shaped executor's constructor
  name), sanitized and bounded because it lands in a public response body and
  an operator's terminal. Doctor reports that name, and a deployment whose
  executor identifies as nothing gets `code executed` rather than a guess. The
  Node template still reads `QuickJS executed`; the Worker example now reads
  `DynamicWorkerExecutor executed` (#368).
- **The Node template's `.env.example` ships an empty `CONNECTA_TOKEN`.**
  `docker-compose.yml` has always promised to refuse a deployment with no
  inbound auth, but its `${CONNECTA_TOKEN:?…}` guard only fires on unset or
  empty — and the file it reads shipped `replace-me`, which is neither. Copying
  `.env.example` and running the README's Docker block therefore produced a
  healthy, port-published deployment whose bearer token was a string published
  in this repository. The value is now empty, so both Compose and `npm start`
  refuse until an operator sets one (#367).
- **The Worker example names the optional peer it imports.**
  `examples/worker` wires `clerkAuth` by default and calls itself the starting
  template for a deployment, but its README listed only `@cloudflare/codemode`
  as an extra install. `@clerk/backend` is an optional peer that never installs
  with Connecta, and `auth/clerk` imports it at the top level, so a copied
  deployment following the README verbatim died at
  `Could not resolve "@clerk/backend"` before it ever reached Cloudflare. The
  deploy section now carries the whole install line for a copy in its own
  repository (#367).
- **A malformed Clerk publishable key fails like a configuration mistake.**
  `clerkAuth` derives its Frontend API origin by base64-decoding
  `publishableKey` and used to hand a bad key straight to `atob`, so the
  placeholder the Workers example ships raised a bare `InvalidCharacterError`
  from inside the returned object — and, on a deployment that builds per
  request, turned every route including `/health` into a 500 whose stack named
  base64 instead of the environment variable. The key's shape is now checked
  where `allowedDomains` is, at construction, and the throw names the option.
  It does not quote the rejected value back: the usual way to land here is
  pasting the secret key into the publishable slot (#366).
- **Notion declares the `required` lists it was missing.** `search`,
  `list_users`, `get_self`, and `create_page` now say which arguments a call
  must carry, so a malformed call is refused locally instead of at Notion. The
  fail-closed schema handling those lists rely on is the package default as of
  #340 (#342).
- **Cloudflare's cursor pagination says so in the schema.**
  `list_zone_rulesets`, `list_kv_keys`, `list_r2_buckets`, and
  `list_r2_objects` now state on both the `cursor` argument and the
  `nextCursor` result that they page by cursor and return no `page` object —
  previously only the usage guide said it (#342).
- **Nested schema properties describe themselves.** The six fields inside
  `bulk_write_kv_values`'s `entries[]` — including the expiry pair, whose units
  and 60-second floor were the entire question — and Notion's
  `sorts[].direction` were shipping bare types, because H5's description rule
  had only ever been read at the top level (#342).

### Removed

- **`ApiOptions.strictValidation`.** Fail-closed schema handling is the only
  behavior, so the opt-in has nothing left to switch. Delete the option;
  nothing else changes (#340).
- **Three Cloudflare named tools; the connection ships 52, down from 55.**
  `set_r2_cors` declared a free-form rule body, so its schema validated the ids
  and waved through the part of the call that fails, and `get_r2_metrics` put
  one account id into a path and returned the response unprojected — both
  measurably weaker than the raw call that replaces them. `delete_r2_cors`
  measured clean and went anyway, to keep the CORS write pair together: with
  the write unnamed, a named delete would leave half of policy management on
  each route. All three are one raw call away, and the guide says which one
  (#350).
- **`examples/node` and `examples/docker`.** Both were diffs from the
  template. `examples/` is the Worker deployment now, and the root
  `.dockerignore` that existed only for the repository-context Docker build
  went with them (#344).
- **`src/`, `.js.map`, `.d.ts.map`, and `assets/` — from the tarball only.**
  All of them are still in the repository; none of them ships. The published
  package is 167 files and 550 KB, down from 357 and 1.1 MB. The stub guides
  left with them and came back written (#348), which is why the file count is
  four higher than the trim alone left it.
  Stepping into Connecta's TypeScript from an installed copy no longer works;
  the emitted JavaScript and the `.d.ts` files beside it do. `check:package`
  now fails on a packed `src/`, `.map`, or `assets/` path, derives the shipped
  guide list from which guides are still stubs, so filling one in ships it, and
  refuses a packed document whose relative link lands on a guide the tarball
  does not carry — the three that pointed at `operations.md` now name it
  instead (#346).

## 0.15.1 — 2026-08-12

The Cloudflare connection now supports legacy user-scoped Global API Keys as
an explicit authentication mode. Scoped API tokens remain the default. The
three guarded raw tools still cover the full v4 path space without adding one
tool per endpoint, and ordinary JSON responses such as GraphQL results now
survive that path intact.

Nothing breaks for existing deployments. They keep their current API token,
credential form, verification tool, and 55-tool surface. A deployment that
needs the legacy scheme opts in and stores the Cloudflare user email and Global
API Key as separate encrypted fields.

### Added

- **Legacy Cloudflare Global API Key authentication.** Set
  `authentication: "globalApiKey"` to send operator-managed `X-Auth-Email` and
  `X-Auth-Key` headers. `verify_global_api_key` checks the pair through
  Cloudflare's authenticated user endpoint, and raw calls cannot replace either
  connector-owned header.

### Fixed

- **Raw Cloudflare calls preserve non-envelope JSON.** Endpoints such as
  `/graphql` return their complete JSON document instead of an undefined
  `result`.

## 0.15.0 — 2026-08-10

Discovery now keeps strong action/object near-matches visible beside complete
matches, gives each compact enum its own bound, and states the grouped, flat,
and describe envelopes plainly. Invalid arguments also stop producing the
contradictory claim that a declared property is undeclared. The result is a
more dependable route from a short query to one correctly shaped call, without
a new tool, a semantic index, or a larger discovery budget.

No published surface is removed. Per-result `queryCoverage` was prototyped on
`main`, measured in cold-agent runs, and removed before this release because it
did not earn its repeated response cost. Deployments upgrading from 0.14.2 can
ignore that experiment. Discovery consumers should note that result order can
improve, an empty output object no longer emits `outputKeys: []`, and a large
enum's compact rendering is now abbreviated; exact JSON schemas remain
available through JSON discovery and `connecta.describe`.

### Changed

- **Complete and partial lexical matches can share a page.** A weak all-term
  description match no longer suppresses a stronger action/object tool.
  Complete matches normally lead; a partial candidate whose full normalized
  tool name occurs in the raw query can compete by score, and other candidates
  covering at least two terms fill the remaining page after all complete
  matches. Stable pagination, connector and safety filters, the no-complete
  any-term fallback, and discovery size bounds remain intact (#326).
- **Large compact enums have a per-node budget.** Each enum receives 256 bytes
  inside the unchanged 1,024-byte schema ceiling. Truncation preserves whole
  values and reports the exact omitted count before `unknown`; an empty enum
  renders as `never`. Small enums remain complete, surrounding property types
  stay visible, and JSON discovery and describe retain every value (#325).
- **Discovery envelopes and schema-key metadata are explicit.** Guidance now
  distinguishes grouped top-level `search_tools`, flat `connecta.search`, and
  the `connecta.describe` tools envelope. Output objects with no declared
  properties omit `outputKeys`, while zero-input objects still report empty
  input-key lists. Program-UI guidance again documents the read manifest and
  its exact `connecta.read(name, args)` route (#324).
- **Non-lexical input no longer becomes a browse.** A non-empty query with no
  ASCII lexical terms returns bounded no-match analysis; mixed input searches
  with its ASCII terms, and echoed query feedback clips at Unicode character
  boundaries rather than splitting a code point (#323).

### Fixed

- **Argument failures report only the constraints that failed.** When a
  declared property violates its enum, type, or another subschema beside
  `additionalProperties: false`, the error no longer also calls that property
  undeclared or exposes the validator's `False boolean schema` wording.
  Genuine unknown properties still produce one `additionalProperties` issue;
  independent false-schema failures, nested paths, empty property names,
  issue truncation, and strict-validation behavior remain accurate (#316).

### Removed

- **Unreleased per-result lexical query coverage.** `search_tools` and
  `connecta.search` do not serialize the experimental `queryCoverage` field.
  Coverage-off beat the verbose wire, the first compact wire regressed
  efficiency, and the trailing form missed its locally precommitted 30-run
  gate: 13/30 clean routes versus 9/30 without coverage (+13.3 percentage
  points, Fisher p=0.422). Ranking, pagination, filters, Unicode handling, and
  page-level partial/no-match `queryAnalysis` remain (#322, #323, #326).

## 0.14.2 — 2026-08-08

Remote MCP connectors can now make one explicit compatibility concession for a
known-legacy server: skip modern version discovery and begin with the ordinary
2025 initialization lifecycle. This is for otherwise functional downstreams
that crash or return a server error when they receive `server/discover` before
`initialize`; COROS build 2.11.15 is the motivating deployment.

Nothing changes for existing deployments. Automatic negotiation remains the
default, and connectors that do not set the new option continue to probe for a
modern server and conservatively fall back to legacy MCP. OAuth, request-scoped
client reuse, catalog pagination, tool calls, and legacy session teardown all
share the same paths after connection.

### Added

- **Per-connector legacy MCP negotiation.** `remoteMcp(id, {
  versionNegotiation: "legacy", ... })` starts directly with `initialize` and
  never sends `server/discover`, allowing known-legacy downstreams to opt out
  without changing negotiation for any other connector (#321).

## 0.14.1 — 2026-08-06

The Cloudflare connection is now an operations surface rather than a narrow
inventory sample. Common zone, Worker, KV, R2, and Pages workflows have named,
closed schemas and lean results; three guarded v4 escape hatches cover Images,
Stream, Email Routing, D1, Queues, and future Cloudflare products without
turning the catalog into an OpenAPI dump. GET remains the only raw path admitted
to programs. JSON mutations and raw or multipart uploads always cross the
destructive boundary, while the configured Cloudflare token remains the final
provider-side capability limit.

Nothing breaks for existing deployments. The original fourteen tool names and
their behavior are unchanged, and deployments can keep their current read-only
token if they only use those reads. Operators who use the new writes must add
the corresponding narrowly scoped Cloudflare permissions. The new raw tools
return provider shapes by design, so programs should project their results just
as they would any other large downstream response.

### Added

- **Named Cloudflare administration across five product areas.** Zone settings
  and rulesets, Worker settings and deployments, KV namespaces/keys/bulk
  values, R2 buckets/objects/metrics/CORS, and Pages projects/deployments/domains
  now have maintained operations with explicit schemas, pagination, projections,
  and safety annotations.
- **Guarded access to the rest of Cloudflare v4.** `cloudflare_api_get` handles
  JSON, text, and base64 reads; `cloudflare_api_mutate` handles JSON POST, PUT,
  PATCH, and DELETE; `cloudflare_api_upload` handles explicit text, base64, and
  multipart bodies. Raw paths cannot be absolute, traverse with `..`, hide a
  query string, or choose their own host.

### Changed

- **Cloudflare credential guidance now covers operational permissions.** The
  guide distinguishes product Read and Write scopes, explains the three raw
  routes, names common media, email, database, and queue paths, and records the
  cursor behavior of R2 object and KV key listings.

## 0.14.0 — 2026-08-03

Connecta went from one maintained prebuilt connection to five. Stripe, Linear,
Notion, and Cloudflare join Mixpanel behind `./providers/<name>`, and together
they answer the question the Mixpanel connection left open: whether a
maintained connection means anything more specific than a wrapper. Stripe and
Linear proxy hosted MCP servers and spend their effort on what a transport
cannot say — Stripe makes production-versus-sandbox a required declaration with
no default and refuses a deployment whose API key contradicts it; Linear
selects a read-only *endpoint* whose token cannot reach a write API, which is a
stronger guarantee than any annotation. Notion and Cloudflare are hand-written
`api()` surfaces, and they exist because shape is the problem rather than
transport: a Notion page is tens of kilobytes of discriminated wrappers and
rich-text runs around a few hundred bytes of meaning, and a generated
Cloudflare wrapper exposed `arguments?: {}[]` in its compact schema and pushed
the real parameter list into a documentation page an agent had to read before
it could call anything. Fifteen and fourteen deliberate tools respectively,
projected down to ids and plain values, with `raw: true` wherever the dropped
detail can matter. None of the four adds a dependency — not to core, not as an
optional peer, not in `devDependencies`. The whole set installs with nothing
extra and none of it is reachable from the root entry.

Nothing breaks. Every export is additive and lives behind its own subpath, no
existing signature moved, and a deployment that configures none of the new
providers can upgrade with a version bump and read no further. Two changes are
worth knowing about anyway. Vetted annotations on a prebuilt connection no
longer argue with an explicit downstream annotation in *either* direction: a
name the downstream explicitly marks `readOnlyHint: true` that no release has
classified now stays callable from `execute_code` instead of failing closed
onto the approval path. Silence on an unclassified name still means not
read-only, so catalog drift is unaffected — this only moves names the
downstream actually spoke about. The one branch that still outranks the
downstream is a name a release reviewed and filed destructive: a
`Delete-Dashboard` arriving with `readOnlyHint: true` is a downstream bug
rather than news, and stays behind `call_destructive_tool`. That asymmetry is
deliberate for now and tracked as an open question (#315). The other change is
text: the `execute_code` code-parameter description gained a sentence about not
aborting on a missing tool match or result key. Everything in `eval/` is
internal and ships in no package (#295, #297, #303, #306, #310, PRs #305–#317).

### Added

- **A maintained Stripe connection at `./providers/stripe`.** `stripe(id, {
  mode, purpose, title?, auth?, connectedAccount?, instructions?,
  maxResultBytes? })` proxies Stripe's hosted MCP server at
  `https://mcp.stripe.com/` over HTTPS, OAuth by default and static headers for
  restricted API keys. `mode` is `"production" | "sandbox"` with **no default**,
  because there is no safe guess between an account that moves real money and
  one that does not. Stripe publishes one endpoint and selects the environment
  by credential, so the mode cannot be routed — instead it is made impossible to
  miss, appearing in the default title, in the description `search_tools` ranks,
  in the first two lines of the guide, and in the admission policy (production
  100 calls/second at concurrency 8; sandbox 25 at 4). A `headers` credential
  carrying a recognizable key prefix (`sk_`, `rk_`, or `pk_` with `_live_` or
  `_test_`) that contradicts the declared mode throws at construction; an OAuth
  connector or an unrecognized credential shape is left alone rather than
  guessed at, and the error names only the two modes, never the key.
  `connectedAccount` requires an `acct_` id and headers auth. Seven reads and
  four writes are vetted fill-in-only.
- **A maintained Linear connection at `./providers/linear`.** `linear(id, {
  purpose, access?, title?, auth?, instructions?, maxResultBytes?,
  callAdmission? })` proxies Linear's hosted MCP server, with `access` selecting
  the endpoint: `"read-write"` (default) at `https://mcp.linear.app/mcp` with
  the `read` and `write` scopes, `"read-only"` at
  `https://mcp.linear.app/mcp/readonly` with `read` alone. Read-only is not a
  client-side filter — the token minted for that endpoint cannot reach Linear's
  write APIs at all. The mode is legible at browse time rather than only after
  the guide is fetched: a read-only connection titles itself `Linear
  (read-only)` and its guide opens with the access note, which is what discovery
  summarizes. The deprecated `/sse` transport is deliberately unreachable. No
  admission policy is imposed by default, because Linear's published limit is
  per user per hour and varies by credential type while Connecta's counter is
  per runtime; a deployment that knows its own ceiling can pass `callAdmission`.
  The read allowlist is a deliberate superset of any one workspace, since
  several tools are plan-gated. Every `save_*` is filed destructive — they are
  upserts.
- **A maintained Notion connection at `./providers/notion`.** `notion(id, {
  purpose, title?, instructions?, credentialLabel?, defaultPageSize?,
  maxResultBytes? })` is the first prebuilt connection built on `api()` rather
  than `remoteMcp()`: fifteen hand-written tools over `api.notion.com` pinned to
  `Notion-Version: 2026-03-11` with no override, because that is the version in
  which databases split into data sources, `archived` became `in_trash`, and
  block append took a `position` object — an older pin would return quietly
  wrong results rather than fail loudly. Ten reads carry `readOnlyHint: true`;
  five writes route through `call_destructive_tool`, with `destructiveHint`
  reserved for the two that replace or remove existing state.
  `update_page_properties` has no `in_trash` argument, so an update can never
  trash a page; `trash_page` is its own named and reversible tool. Lean
  projections are the headline — properties flattened, rich text reduced to
  plain strings, `search` dropping properties entirely, `get_page` reporting
  what Notion truncated at 25 references — and seven reads take `raw: true` to
  return the untouched payload where the dropped detail matters. Errors map to
  what the caller should do next: 403 is deliberately not `auth_required`,
  because re-authorizing cannot grant a capability or share a page, and 404 says
  out loud that Notion returns it both for a missing object and an unshared one.
  Admission pairs a 180-per-minute rolling budget with `maxConcurrency: 3`,
  because a budget alone is an average and an average cannot stop a program
  firing forty calls in one tick. Its guide is the only one of the four marked
  `required`.
- **A maintained Cloudflare connection at `./providers/cloudflare`.**
  `cloudflare(id, { purpose, title?, accountId?, zoneId?, baseUrl?,
  credential?, instructions?, maxResultBytes?, maxConcurrency? })` is fourteen
  hand-written tools over the v4 REST API, fetch-native and dependency-free:
  Cloudflare publishes an official SDK and this connection does not use it,
  because the SDK's typed wrappers and pagination helpers are exactly what a
  projected result and a `page.hasMore` boolean replace. `test/package-surface.test.ts`
  pins the claim — the `cloudflare` package must appear in no dependency list at
  all, and every import in the provider must be relative. Every tool carries a
  complete closed schema: `additionalProperties: false`, an accurate `required`
  list, an `enum` on every constrained field, a description on every property
  (asserted, not claimed), and per-endpoint `perPage` bounds. Because
  `strictValidation` refuses an out-of-range page size locally, the schemas
  record *whose* bound is being enforced and the descriptions say so out loud:
  Cloudflare's own where documented, this connection's cap where Cloudflare's
  nominal ceiling is unusable (`list_dns_records` caps at 1,000 against a
  documented 5,000,000), and this connection's entirely where Cloudflare
  documents none (`list_pages_projects`). Twenty-one DNS record types are
  exported as `CLOUDFLARE_DNS_RECORD_TYPES`. Admission mirrors the documented
  1,200-per-five-minutes with a default concurrency of 6.

### Changed

- **Explicit downstream annotations win in both directions.** A prebuilt
  connection's vetted classification was already fill-in only against a
  downstream saying a name is *less* safe than the allowlist claims. It now also
  yields to a downstream saying a name is safe when no release has classified
  that name at all: an explicit `readOnlyHint: true` on an unreviewed tool is
  kept, and the tool stays callable from `execute_code`. On a name no release
  has reviewed, the downstream's word is the only evidence there is. Silence
  still means not read-only, so catalog drift fails closed exactly as before,
  and a name a release reviewed and filed destructive still outranks a
  downstream `readOnlyHint: true` — an open question rather than a settled
  invariant (#315). Mixpanel deployments are the ones that can observe this
  today: a tool Mixpanel explicitly annotates read-only that this release's
  allowlist has never seen moves off the approval path.
- **`execute_code` tells a program not to abort on a missing key.** The code
  parameter's description gained: "So does aborting on a missing tool match or
  result key — re-search, describe, or read the result's actual keys here
  instead." The eval lane that motivated it measures whether a program shapes
  its result in the run that produced it rather than returning catalog data for
  a later call.
- **`documentation/` gained a guide per maintained connection** — `stripe.md`,
  `linear.md`, `notion.md`, `cloudflare.md` — and `connectors.md` now lists all
  five. Its custom-`remoteMcp()` example moved off Linear to an in-house deploy
  server, as did the Docker example's OAuth demo, since Linear is now a prebuilt
  connection rather than an illustration of hand-writing one.

### Fixed

- **`api()` connectors await their handlers.** `callTool` returned the handler's
  promise without awaiting it, so a handler that threw before its first `await`
  sat handler-less through the thenable-adoption microtask and was reported as
  an unhandled rejection by workerd and vitest even though the caller caught the
  typed failure. It is now a caught typed failure and nothing else. Affects
  every `api()` connector, hand-written or prebuilt.
- **An empty-query browse of an unavailable catalog says so.** A browse has no
  terms to analyze and so reported nothing at all, which was indistinguishable
  from a connector that simply exposes no tools — while the guidance on a scoped
  miss recommends exactly that browse. A browse scoped to an unavailable
  connector now carries `unavailableConnectorCount`, the typed `catalogError`,
  and guidance naming it; an unscoped browse carries the count and a
  scope-by-connector pointer but no `catalogError`, because one connector's
  failure is not another browse's context. A configured connector that
  correctly exposes no tools still reports no analysis, so empty, unavailable,
  and unknown do not serialize alike.
- **An empty-query browse of an unknown connector reports the unknown
  connector.** A browse scoped to an id that is not configured now returns
  `connectorScope`, `unknownConnector`, and the same omit-the-connector guidance
  the term-bearing path already gave. Nothing was attempted, so there is no
  count and no `catalogError`, and the response names no connector but the one
  the caller supplied — listing what else is configured would answer a question
  they did not ask, past a filter they may not pass.

### Internal

- **A reference-connection lane in `eval/`.** Six cases — discovery, a simple
  read, a dependent reduction, invalid arguments, an unavailable credential, and
  write routing — run a cold agent against a second isolated deployment whose
  `cloudflare()` connector is the real constructor with only the network
  doubled, reached through the already-documented `baseUrl`. Schemas,
  `strictValidation`, annotations, projections, admission, guide, and error
  mapping are the shipped ones, and credentials go through the real vault; no
  product surface was added for the benchmark. Write routing is the only case
  permitted across the destructive boundary, and the fixture exposes a
  downstream-effects endpoint as independent evidence. `eval/` is not in the
  published `files` allowlist; deployments never see it.

## 0.13.0 — 2026-08-03

Everything an agent reads before it calls anything got more selective. Connecta
ships its first maintained prebuilt connection — `mixpanel()` behind
`./providers/mixpanel`, one import returning one ordinary `Connector` with the
provider's endpoint, region, auth, and rate-limit defaults already right — and
the ethos now names a maintained prebuilt connection the preferred authoring
path, with `remoteMcp()` and `api()` staying equal first-class primitives for
everything nobody maintains. Connector guides became structured: a guide can
declare a bounded `summary` and mark itself `required`, and discovery carries
`guideSummary` with `guideRequired`/`guideRequiredReasons`, so an agent fetches
a guide when it changes the call and skips it when a complete read-only schema
already says everything. A connector-scoped search whose catalog is down now
returns a typed `catalogError` instead of advice to retry later. And the tool
descriptions stopped inviting the two failures the new cold-agent benchmark
kept catching: a top-level search that duplicates the one the program was about
to run, and a program guessing at a result shape it never read.

No API breaks. `usageGuide` still accepts a plain markdown string and means
exactly what it did; every new discovery field is additive and absent unless
earned. What changed under existing deployments is text, and it is worth
knowing about: the served tool descriptions and the MCP `instructions` string
are rewritten, and `skills({})` now summarizes a connector guide from its first
body line rather than its heading — a guide opening `# Acme` that used to list
as "Acme" now lists as the sentence beneath it. The built-in usage skill also
grew, because the per-connector guides section is now appended unconditionally
rather than only where a guide exists; that keeps the shared guide
byte-identical across every deployment, so an agent that read it once in a task
never needs a second local copy, at the cost of one paragraph in deployments
with no guides. Upgrading is a version bump and nothing else — there is no new
configuration, no new dependency, and no behavior a deployment must opt into
(#294, #295, #296, #297, PRs #298–#302).

### Added

- **A maintained Mixpanel connection at `./providers/mixpanel`.**
  `mixpanel(id, { purpose, region?, auth?, instructions?, title?,
  maxResultBytes? })` proxies Mixpanel's hosted MCP server with the endpoint
  chosen by data residency (`us`, `eu`, `in`, default `us`), OAuth by default
  and static headers for service accounts, HTTPS required, and a rolling
  600-calls-per-hour admission budget matching the provider's published limit.
  It carries a maintained usage guide — start at `Get-Projects`, then
  `Get-Business-Context`; discover names instead of guessing spellings; fetch
  `Get-Query-Schema` before `Run-Query` — to which a deployment may append its
  own account instructions. The subpath is an optional import, not a
  dependency: nothing new installs with core.
- **Fill-in-only vetted safety annotations.** The connection classifies 63
  Mixpanel tools — 35 read-only, 28 writes split into additive creates and
  destructive edits — but only where the downstream is silent. An explicit
  `destructiveHint: true` or `readOnlyHint: false` from Mixpanel on an
  allowlisted read name wins, because that is the downstream saying this
  release's allowlist is wrong. Tools this release has never seen fail closed
  to approval-visible rather than being assumed safe.
- **`ConnectorUsageGuide`.** A connector may now declare
  `usageGuide: { content, summary?, required? }` instead of a bare string.
  `summary` is the bounded line discovery shows; `required: true` says correct
  use always depends on conventions no tool schema can carry. Mutations and
  truncated schemas already require review and do not need the flag.
- **`guideSummary`, `guideRequired`, and `guideRequiredReasons` on discovery.**
  `search_tools`, `connecta.search`, and `connecta.describe` now say what a
  guide covers and whether it must be read first, with the reason named:
  `connector_required` and `approval_required` stand however far a schema is
  expanded, while `schema_truncated` clears once describe returns the exact
  shape. A connector-scoped search that matches nothing still surfaces the
  connector's guide, so an agent that searched the wrong terms learns the
  vocabulary instead of concluding the connector is empty.
- **A scoped `catalogError`.** A search explicitly scoped to one connector
  whose catalog is unavailable now returns the classified failure — `code`,
  bounded `message`, `retryable`, and `retryAfterMs` when known — so an agent
  can tell a transient outage from one an operator has to clear. Exactly four
  fields, pinned by a test: an unscoped search still gets only
  `unavailableConnectorCount`, because one connector's failure is not another
  search's context.

### Changed

- **Routing guidance no longer invites redundant discovery.** Top-level
  `search_tools` is now reserved for a single unreduced read or for
  write-capable work; anything involving reduction, dependent steps, loops, or
  joins is one `execute_code` program that searches and calls inside the run.
  Search guidance also tells an agent to scope to an obvious connector id and
  to require purpose, input, truncation, safety, and output fit rather than
  taking the first lexical match. Measured against the shipped text over five
  repetitions, route compliance went from 9/30 to 25/30.
- **`call_destructive_tool` carries the guide note.** Destructive multi-step
  work keeps its route through top-level discovery — `execute_code` admits only
  read-only tools — and its description now says to inspect the address and
  fetch any guide it names before a consequential call.
- **The ethos prefers prebuilt connections, and refuses a registry.** The
  decisions table accepts prebuilt connections as the preferred authoring path
  *when connecta maintains one*, fenced: exactly one ordinary `Connector` with
  no extra privileges, never a bundle or preset, tools hand-written or proxied
  rather than generated from a schema document, and vetted annotations that
  only fill in downstream silence. A provider registry or integration
  marketplace is refused outright — prebuilt connections are imports, not
  listings, and discovery happens in documentation, never at runtime.
- **The usage skill is byte-identical everywhere.** The per-connector guides
  section is appended unconditionally and rewritten to route on
  `guideRequired`/`guideSummary` rather than telling agents to read every
  guide before first use. Guide-free deployments still pay no fixed
  tool-description cost — the conditional notes in the meta-tool descriptions
  remain absent.
- **Guide summaries prefer substance over headings.** `skills({})` reads a
  guide's first meaningful body line, falling back to the heading and then to
  the connector description, so a listing describes what a guide says rather
  than what it is titled.

### Fixed

- **The Mixpanel connection could not have booted.** Its call-admission rule
  paired a budget with `retryAfterMs` — a queue setting without a queue, which
  the admission controller refuses at construction. No suite caught it because
  every suite stubbed remote-MCP before the registry saw the connector; a new
  suite now boots two accounts through the real `createConnecta` with `fetch`
  rigged to throw, proving the boot and the per-account address, catalog,
  storage, credential, and budget namespaces.
- **Tool descriptions claimed a waiver describe already performs.** Three
  descriptions said schema expansion never clears a guide requirement while
  `describe` cleared `schema_truncated` on every call. The text moved to the
  behavior rather than the reverse.
- **Package-surface guards derive from `src/providers/`** instead of naming
  `mixpanel.ts`, so the next provider fails them only for a real reason.

### Internal

- **A cold-agent benchmark lane in `eval/`.** Fourteen cases across two lanes —
  eight measuring whether an agent meeting a connector cold discovers, routes,
  and recovers, six measuring route compliance for the description rewrite —
  with a comparator that refuses to compare runs whose harness, scoring, or
  sandbox fingerprints differ, and reports a `productSha256` over `src/**`. A
  baseline and a candidate cut from one working tree record the same commit and
  the same dirty flag, and only the fingerprint says whether the candidate
  measured changed code. It also reports host-routing probes separately from
  foreign calls, so a contaminated run announces itself instead of reading as a
  product regression. `eval/` is not in the published `files` list; deployments
  never see it.

## 0.12.2 — 2026-08-02

Rendered programs can now bind a small, explicit set of read-only connector
calls into their view. `connecta.ui(html, { reads })` validates every binding
against the request-local catalog before accepting the UI, and the trusted
Apps shell exposes only those names and declared view arguments through
`connecta.read`. The program markup never receives connector addresses or a
general tool channel, and mutation-capable tools remain unavailable. Existing
`connecta.ui(html)` calls are byte-for-byte unchanged and remain display-only;
deployments whose views do not need refresh, pagination, or drill-down reads
can ignore this release. No deployment configuration changes are required
(#287, #289, PR #290).

### Added

- **Bounded read bindings for rendered views.** Programs may bind 1–32 names
  to catalog addresses proven read-only, with optional fixed arguments and an
  allowlist of view-supplied arguments. The manifest shares the existing
  emitted-byte budget and binding does not dispatch a call or spend the
  program's host-call budget.
- **A narrow `connecta.read(name, args)` view API.** The trusted outer shell
  translates bound names into ordinary `call_tool` requests, reusing its
  current authorization, catalog, and safety checks. It rejects unknown names,
  undeclared arguments, fixed-argument overrides, and more than eight
  concurrent reads.

### Changed

- **The program UI resource advances to `/v2`.** The new shell requires the
  host's MCP Apps server-tools capability and makes only `call_tool` visible to
  the app; the other six meta-tools remain model-only. Display-only views do
  not receive the read bridge.
- **The UI security contract is explicit.** The new design record defines the
  data flow, threat model, validation rules, executor parity, and the boundary
  between accepted reads and still-gated mutations.

## 0.12.1 — 2026-08-01

Instructions, not behavior. Calling-side feedback and a first-hand run of the
render loop found the same gap twice: a program that renders a view has to guess
at shapes the text never showed it. Guessing `{ result }` for a batch entry
fails silently through optional chaining — the run succeeds, the view renders,
and it is confidently empty — so the entry envelope now rides the
`connecta.call`/`connecta.batch` capabilities bullet rather than prose three
paragraphs down. The `connecta.ui` bullet and a new `U12` state the other half:
the model reads the return value, not the view, so a program that renders one
also returns the summary built from the same variables the view renders. No
runtime path changed. The only deltas a deployment ships are the served
`execute_code` description, the served usage skill, and the docs — upgrade and
its agents simply read better instructions. Nothing breaks, and a deployment
whose agents never render a view can ignore all of it; for the ones that do,
the new text is the entire release (#282, PR #284).

### Changed

- **The batch entry envelope is stated where it is read.**
  `execute_code`'s `connecta.call`/`connecta.batch` bullet now carries
  `{ address, ok: true, data }` / `{ address, ok: false, error, errorDetails }`
  and says to destructure that, not a bare result. Hosts truncate long
  descriptions, so the bullets are a fixed budget: the text moved weight
  forward instead of adding it and came out net shorter, now under a
  4,400-character ceiling test.
- **The return value is what the model reads.** The `connecta.ui` bullet and
  the new normative `U12` in `documentation/code-mode.md` bind program authors
  to returning the summary built from the same variables the view renders — a
  view the return value does not mirror is a view nobody in the loop can check.
  Connecta enforces nothing here; it never reads the HTML or diffs it against
  the return, because a heuristic there would be the host-side projection the
  ethos already refuses.
- **The usage skill has a guarded-render recipe.** A "Rendering a view" section
  says to fetch first and check the shape in code, and on a surprise — empty
  array, missing key — to return a trimmed first record instead of rendering.
  The wrong view becomes the sample you needed.
- **Result sampling on the catalog surface is refused.** The former ethos
  decisions table records `sample` / `dryRun` as refused: sampling is execution
  and cannot ride a catalog read, most tools carry required arguments no
  sampler can invent, and a program that checks the shape before rendering
  already hands back the first record inside the run it was going to make
  anyway, at zero new surface.

## 0.12.0 — 2026-08-01

Programs gained a *view*. `execute_code` code can now call `connecta.ui(html)`
to hand the client one rendered MCP Apps view of the run — the thing
`connecta.emit` could not do, which is give a human something to look at while
the model keeps its cheap textual summary. Programs supply HTML content and
nothing else: the only `ui://` URI in the system is connecta's build-time shell,
so nothing a client could dereference is derived from anything a program said,
and the shell forwards no channel from the program's markup back to the host.
The channel is additive — a program that never calls `connecta.ui` produces the
byte-for-byte prior response, no executor changed to carry it, and there is no
new budget knob. Deployments do gain a `resources` capability and one extension
declaration, both of which the design requires before any host will render.
The design record is [`records/mcp-ui-design.md`](https://github.com/zackbart/connecta/blob/main/records/mcp-ui-design.md) (#266); the contract is
`code-mode.md`'s "Rendered output" clauses (#277).

### Added

- **`connecta.ui(html)` inside `execute_code`.** One non-empty HTML string, at
  most one payload per run, delivered on success only in the tool result's
  `_meta["connecta/ui"]` with `ui: true` on the JSON envelope. A failed program
  discards it visibly (`uiDiscarded: true`), alongside `emittedDiscarded` when
  one failure loses both. The payload spends the existing
  `execute.maxEmittedBytes` aggregate, no block count, and no host calls.
- **The MCP Apps shell.** A static connecta-authored HTML5 template at
  `ui://connecta/program-ui/v1` (`text/html;profile=mcp-app`), served by a
  `resources/read` handler that answers exactly that URI; `resources/list` is
  served and returns an empty list. `execute_code` declares it through
  `_meta.ui.resourceUri` with `_meta.ui.visibility: ["model"]`, and the server
  declares the `io.modelcontextprotocol/ui` extension — the one extension
  connecta advertises, without which no host renders anything.
- **`diagnostics.ui`.** With `diagnostics: true`, the accepted payload's
  serialized byte size, distinct from the `emitted` aggregate.

### Fixed

- **Visible output discarded during QuickJS shutdown.** Closing the executor
  after a program starts now reports accepted blocks and UI as discarded on
  both error paths; admission failures before execution remain unchanged. (#279)

## 0.11.0 — 2026-07-31

**This is a breaking deployment release.** Connecta no longer carries the old
executor-free compatibility surface. Every deployment must configure an
executor and now exposes the same seven tools; construction refuses to boot
without one. Existing code-first deployments keep their model-facing surface.
Node deployments that omitted an executor must add `quickJsExecutor()`, while
Workers deployments must configure a `DynamicWorkerExecutor` and its paid-plan
Worker Loader binding. Remove any `surface` setting during the upgrade. (#273)

The consolidation also removes the classic-only handlers and configuration
that had become two implementations of the same work. Discovery and batching
now have one home inside `execute_code`, while `call_tool`,
`call_destructive_tool`, and result retrieval remain explicit host boundaries.
The superseded code-first gate has been reduced to its surviving measurement
record instead of retaining a second executable version of the product.

### Changed

- **An executor is required.** `ConnectaConfig.executor` is no longer optional;
  use `quickJsExecutor()` from `@zackbart/connecta/quickjs` on Node or
  `DynamicWorkerExecutor` from `@cloudflare/codemode` on Workers. The CLI
  template, examples, doctor, documentation, and package smoke test all enforce
  the same deployment shape.
- **Every MCP connection advertises exactly seven tools.** The former
  top-level `list_connectors`, `describe_tools`, and `batch_call` registrations
  are removed. Their supported equivalents are `connecta.search`,
  `connecta.describe`, and `connecta.batch` inside `execute_code`.
- **The old surface controls fail explicitly.** Supplying the removed
  `ConnectaConfig.surface` option throws instead of being ignored. The
  classic-only `calls.maxBatchResultBytes` option also throws; program batching
  is bounded by the executor and `connecta.batch` limits, while individual
  calls still honor `calls.maxResultBytes` and connector overrides.
- **Cloudflare deployments require code mode.** The Worker example now requires
  its `worker_loaders` binding and the Workers Paid plan rather than falling
  back to the classic surface when the binding is absent.
- **The retired code-first gate is archival.** Its executable harness is
  removed now that code-first is the sole product surface; the current-version
  audit remains the live measurement path.

## 0.10.6 — 2026-07-31

Programs gained a rich-output channel. `execute_code` code can now call
`connecta.emit(block)` to deliver text, image, and audio MCP content blocks
alongside its JSON return value — the piece code mode was missing for output
that cannot be projected, like a screenshot a downstream tool returned. The
channel is additive: a program that never emits produces the byte-for-byte
prior response, no executor changed to carry it, and deployments that do
nothing get sensible budgets. The design record is
[`records/rich-output-design.md`](https://github.com/zackbart/connecta/blob/main/records/rich-output-design.md) (#267); the contract is `code-mode.md`'s
"Emitted output" clauses (#270).

Agent recovery is now executable data instead of prose at the remaining local
failure points. Address mistakes, approval reroutes, shortcut collisions, and
paged results identify their next call directly; activity classifies those
moments without retaining payloads. Connector behavior and approval authority
are unchanged.

Alongside both, three pieces of runtime text stop naming tools the receiving
surface does not serve — a routing failure connecta authored itself, and one the
always-loaded-text sweep missed because it only reads descriptions, not error
strings and tool results. All three fixes are agent-visible wording; no wire
shape, tool surface, or policy changes. Operators who tightened
`discovery.probeTimeoutMs` also get that deadline honored inside `execute_code`,
which had been probing at the 30-second default no matter what was configured.

### Added

- **`connecta.emit(block)` inside `execute_code`.** Strictly validated
  `text` / `image` / `audio` blocks, collected host-side and appended to the
  result after the JSON envelope on success only; a failed program discards
  them visibly (`emittedDiscarded`). Budgets fail loudly at the emit call and
  spend no host-call budget.
- **`ConnectaConfig.execute.maxEmittedBytes` / `.maxEmittedBlocks`.** The
  emission budgets, defaulting to 4,000,000 serialized bytes and 32 blocks per
  run.
- **`diagnostics.emitted`.** With `diagnostics: true`, one payload-free
  aggregate (block count and serialized bytes) when a program emitted.
- **Local routing failures carry structured recovery.** Unknown addresses and
  tools suggest scoped discovery, read-path policy refusals preserve the
  canonical address for `call_destructive_tool` — with the original arguments
  when they fit a 512-byte echo budget, and an instruction to re-send them when
  they do not — and ambiguous code-mode aliases list every canonical
  `connecta.call` candidate. The suggested discovery route follows the caller's
  own surface: `search_tools` for a top-level call, `connecta.search` with the
  same arguments for a miss inside `execute_code`, which cannot call a tool.
  The address gets the same 512-byte budget as the argument echo but the
  opposite rule — clamped with a `…` marker rather than dropped, since the
  address is the thing being corrected. Short addresses, which is all real
  ones, come back exact.
- **Destructive calls accept explanatory context.** An optional `reason` of at
  most 500 characters gives the MCP host human-readable intent without entering
  downstream arguments or granting authority. An empty or whitespace-only one
  is treated as absent rather than failing the call.
- **Activity exposes coarse agent friction.** Typed codes derive
  `tool_not_found`, `schema_retry`, `destructive_reroute`, `auth_required`, or
  `result_too_large`; no payload or raw error text is added.

### Changed

- **Paged results name the exact next call.** `call_tool` and `batch_call`
  truncation notices include `get_result` arguments with the generated id and
  byte offset zero. Program results and oversized discovery responses still
  carry no `get_result` route: paging a program's return value is refused by
  design, and a program can shrink anything.
- **`nextAction` is a wider union than it was.** `search_tools` routes may now
  omit `arguments.connector` (an unknown *connector* cannot scope discovery to
  itself), the ambiguous-alias route is keyed `function: "connecta.call"` with
  no `tool` at all, and in-program discovery recovery is keyed
  `function: "connecta.search"` carrying the same `{ query, connector?,
  includeSchemas }` arguments the tool route does. A consumer that narrowed on
  `nextAction.tool` must handle the function-keyed shapes too.
- **An address that resolves to nothing is now recorded.** A call to a
  connector id that does not exist emits one activity event at the address as
  written, with `unknown_address` and `tool_not_found` friction — provided the
  address splits into the `<connectorId>.<toolName>` shape activity keeps; one
  with no interior dot still records nothing. Previously the single most common
  address mistake left no trace at all. Addresses were already a first-class
  activity field; nothing new is retained. Because those fields now hold
  caller-authored text, the recording seam clamps `connectorId` and `toolName`
  at 128 UTF-8 bytes each and `address` at 257, marked with `…` — far past any
  real id, far short of an invented 40 KB one.
- **A truncated result is friction, not an error.** An oversized result reports
  `friction: "result_too_large"` on an `outcome: "success"` event and writes no
  `errorCode`, so consumers counting error codes stop counting truncated
  successes as failures. The Worker D1 example gains a `friction` column;
  existing tables need `ALTER TABLE tool_call_activity ADD COLUMN friction
  TEXT` before deploying it.

### Fixed

- **Discovery errors stay on their advertised surface.** The over-100-address
  rejection and the catalog-probe timeout label now name `describe_tools` or
  `connecta.describe` according to the route the caller actually took, so a
  program is never told to split its list across a tool it cannot call. The
  route is passed in explicitly rather than inferred from the deployment's
  surface: a classic deployment with an executor serves `describe_tools` at top
  level while every in-program describe still arrives through
  `connecta.describe`.
- **The OAuth handoff points at a check the caller can run.** `authorize_connector`
  is registered on both surfaces, but its success instructions told every agent
  to "re-run `list_connectors`" — a tool the code-first surface folded away. A
  code-first deployment is now told to retry the original call and confirm the
  catalog loads with `connecta.search` inside `execute_code`; the classic
  wording is unchanged.
- **`discovery.probeTimeoutMs` reaches code mode.** The sandbox's catalog
  service received the deployment's discovery concurrency but not its probe
  deadline, so an in-program `connecta.describe` against a hung connector waited
  the 30-second default regardless of operator configuration.

## 0.10.5 — 2026-07-30

A consumer-audit recovery release. Schema discovery now provides the bounded
key contracts an agent needs before its first read, a single-address describe
no longer requires plural ceremony, and field-projection failures teach the
array syntax when that is the likely mistake. Discovery payload ceilings and
write admission are unchanged.

### Changed

- **Schema search exposes usable key contracts on both surfaces.**
  `search_tools` now includes `inputKeys`, `requiredInputKeys`, and `outputKeys`
  alongside bounded plain-object schemas, matching code-mode discovery.
  Truncated shapes omit their corresponding key list instead of repeating a
  large partial inventory.
- **One address has a singular describe form.**
  `connecta.describe({ address: "connector.tool" })` complements the bounded
  plural form. Supplying both forms is rejected with a direct conflict error.

### Fixed

- **Projection misses teach array traversal when applicable.** Tool guidance
  documents `results[].id`, and a plausible `results.id` miss gains a targeted
  hint when the declared output schema confirms the array path.

## 0.10.4 — 2026-07-30

A small code-mode recovery release. The `execute_code` contract now shows the
literal object shape required by `connecta.describe`, and its validation error
repeats that shape when a program passes a bare address or array. Valid programs
and deployments without an executor are unchanged.

### Fixed

- **`connecta.describe` states its argument shape at both failure points.** The
  tool description now spells out `{ addresses: ["<connectorId>.<toolName>",
  ...] }`, and a malformed call receives the same actionable example instead of
  only learning that `addresses` must be an array.

## 0.10.3 — 2026-07-30

Two agent-recovery gaps are closed without changing the seven-tool surface.
Code-mode search now points directly at connector guides, and predictable
remote argument mistakes return bounded schema findings before provider
dispatch. Deployments without connector guides and calls with valid arguments
are unchanged.

### Fixed

- **Connector guides survive code-mode search.** Every guided tool returned by
  `connecta.search` carries the same `connector:<id>` identifier as
  `search_tools`, including scoped, paginated, and partial results.
- **Remote argument mistakes are structured and non-retryable.** Supported
  advertised input schemas produce `invalid_args` with bounded JSON Pointer,
  keyword, and expected-shape findings across direct, destructive, batch, and
  generated-code calls. Submitted values are not copied into recovery metadata,
  and unknown provider error formats remain generic.

## 0.10.2 — 2026-07-30

A prescribed deployment path for agents and operators. `connecta init` now
creates one small, reviewable Node project with exact dependencies and
auto-discoverable conventions; `connecta doctor` proves the running endpoint is
healthy, advertises the intended seven tools, and can actually execute a
harmless QuickJS program. The initializer never merges into an existing path,
and it stages the complete project before an atomic rename so an interrupted
setup leaves nothing half-created. **Existing deployments are unchanged.** The
new template refuses to start without an explicit bearer token, while the
repository Docker example now selects the same code-first surface by default.

### Added

- **One command to create the prescribed deployment.**
  `npx @zackbart/connecta init <directory>` writes only the deployment config,
  exact package manifest, TypeScript config, environment example, ignore rules,
  README, and canonical `AGENTS.md` with `CLAUDE.md` pointing to it. The command
  refuses every existing destination and pins the generated project to the
  initializer's exact Connecta version.
- **A live deployment doctor.** `CONNECTA_TOKEN=… connecta doctor` checks
  `/health`, requires the exact seven-tool code-first surface, and runs
  `async () => 42` through `execute_code`. Requests are bounded to ten seconds,
  bearer tokens are accepted only from the environment, and remote plaintext
  HTTP is refused.
- **Artifact-level setup qualification.** The package smoke now installs the
  packed tarball, initializes a deployment, checks overwrite refusal, installs
  and typechecks the generated project, verifies tokenless startup fails,
  starts it with auth, and runs the live doctor through QuickJS.

### Changed

- **Agent instructions have one source of truth.** `AGENTS.md` is canonical in
  the package repository and generated deployments; `CLAUDE.md` is a symlink
  where the filesystem supports it.
- **The setup material ships with the package.** The standalone template,
  agent-facing documentation, ethos, and usable Node and Worker examples are
  available beside the installed package. Docker remains explicitly
  repository-only because its reproducible build consumes repository inputs.
- **The Docker example is code-first by default.** Its entrypoint configures the
  bounded QuickJS executor instead of leaving operators to infer and add it.

### Fixed

- **The prescribed Node deployment no longer has a known fallback secret.**
  Both the generated template and repository example refuse startup when
  `CONNECTA_TOKEN` is absent.
- **Failed initialization no longer strands a partial destination.** Work is
  assembled in a uniquely named sibling directory, cleaned on failure, and
  renamed into place only when complete.

## 0.10.1 — 2026-07-30

An inbound-auth escape hatch for MCP clients whose OAuth implementations do not
interoperate cleanly with a Connecta deployment. Eligible Clerk operators can
now issue named, revocable Bearer tokens from `/tokens`; each call is attributed
to the token's immutable identity while activity history resolves the current
friendly name. The secret is shown once, only a SHA-256 digest is stored, and a
token can authenticate MCP without gaining operator privileges. **Deployments
that do not set `accessTokens: {}` are unchanged.** Enabling it requires a
storage adapter with `list(prefix)` and a Clerk auth provider so token lifecycle
operations remain behind the human operator boundary.

### Added

- **Managed MCP access tokens.** `accessTokens: {}` adds a Clerk-only operator
  ledger for creating, naming, renaming, and revoking `cta_…` Bearer tokens.
  `maxActive` defaults to 100 and can be configured from 1 through 1,000.
- **Token-attributed activity.** Calls authenticated by a managed token record
  its immutable token ID and resolve the current friendly name when an eligible
  operator reads activity. Revoked metadata remains as a tombstone so historical
  attribution survives rotation.
- **Enumerable storage.** `KVStorage.list(prefix)` is available for durable
  metadata ledgers, with implementations in the built-in memory and file
  adapters and the Cloudflare Workers KV example.

### Fixed

- **One-time secrets leave no reusable operator-UI state.** The plaintext token
  disappears when it is dismissed, when the operator navigates away or signs
  out, and before the document enters the browser back-forward cache. The create
  form stays unavailable while a newly issued secret is waiting to be stored.

## 0.10.0 — 2026-07-30

**Code-first is what a model sees.** A deployment with an executor now serves
seven meta-tools instead of ten: `list_connectors`, `describe_tools`, and
`batch_call` are no longer top-level tools, and their behavior lives in
`connecta.search`, `connecta.describe`, and `connecta.batch` inside a program.
Nothing became unreachable and no policy machinery changed — writes still cross
`call_destructive_tool`, and `call_tool` deliberately stays, because a single cold
call is measurably cheaper direct than through a program. What breaks is a client
that calls one of the three folded names against an executor-backed deployment:
it gets an unknown-tool error. The always-loaded instructions, the `skills`
guidance, and the routing sentences in `call_tool`, `search_tools`, `get_result`,
and `execute_code` are rewritten for that surface, which measures 19.6% smaller
serialized tool definitions (10,675B → 8,587B), correcting the exploration's ~32%
estimate. **An executor-free deployment can ignore all of it**: it serves the same
nine tools with the same descriptions and the same instructions as before, byte
for byte. `surface: "classic"` alongside an executor restores the ten-tool shape.

The default was flipped by owner decision for a single-operator deployment rather
than by the repeated per-model eval that [former ethos](https://github.com/zackbart/connecta/blob/main/decisions/0001-ethos-verdict-table.md) had gated it on;
that row now records the decision and its reasoning, and
[`eval/code-first-gate`](./eval/code-first-gate/README.md) remains as measurement
with all three of its arms now real deployment shapes rather than harness
simulations.

The code-mode guest API is now specified rather than merely described:
[`documentation/code-mode.md`](./documentation/code-mode.md) states what a
program is promised — surface, addressing, error shapes, projection, retry,
cancellation, limits, activity — with clause identifiers the tests cite, and
names the QuickJS/Dynamic Worker divergences as documented exceptions instead of
leaving them to be discovered. Both executors now run the same contract case
table, the Workers arm against a real Dynamic Worker in workerd. Writing the
clauses down turned up four places where the code did not quite match the
behavior worth having; those are the changes below, all additive or corrective,
and one of them (retryable policy refusals) reaches `call_tool` and `batch_call`
as well as programs.

### Changed

- **The code-first surface is the default wherever an executor is configured.**
  Seven tools: `execute_code`, `search_tools`, `call_tool`,
  `call_destructive_tool`, `authorize_connector`, `get_result`, `skills`. Four
  overlapping ways to reach one connector became two — `search_tools` then
  `call_tool` for a single cold read, one `execute_code` run for everything wider.
  An executor-free deployment is unchanged.
- **`ConnectaConfig.surface`** overrides what the executor implies. The reason to
  set it is `"classic"` beside an executor, which is the ten-tool shape the eval
  gate's incremental arm measures. `"code-first"` without an executor throws at
  construction rather than advertise a program surface that does not exist, as
  does any other value.
- **The eval gate configures its arms instead of faking one.** `gate-server.ts`
  no longer filters `tools/list` or rewrites connecta's descriptions: all three
  arms are ordinary deployments, so the harness measures the product and the arms
  are byte-for-byte identical in the transport layer.

### Added

- **Typed failures inside `connecta.batch`.** A failed call now reports
  `{ address, ok: false, error, errorDetails }`, where `errorDetails` is the
  same typed object `batch_call` returns (`code`, `retryable`, `retryAfterMs`,
  and the `auth_required` recovery envelope). A thrown host error crosses the
  sandbox bridge as a bare message in every executor, so this is the one channel
  through which a program can tell a policy refusal from a transient failure
  instead of cheerfully retrying the refusal. Programs reading `error` are
  unaffected. An entry connecta could not even attempt — a malformed call object
  — reports `batch_call_failed`, the code `batch_call` already uses for the same
  situation.

### Fixed

- **A policy refusal can no longer look retryable.** `unknown_address`,
  `unknown_tool`, `ambiguous_tool_alias`, and
  `destructive_tool_requires_approval` now pin `retryable: false` instead of
  deriving it from their own message text. Those messages embed the address the
  caller asked for, and the heuristic that classifies connector errors matches
  `503`, `429`, and `temporar`, so a connector named `svc-503` or
  `temporary-export` turned a refusal that will never succeed into one an agent
  was told to retry. This affects `call_tool` and `batch_call` too, not only
  programs.
- **An uncaught discovery-bound failure inside a program is typed.** A bad
  `limit`, an oversized `addresses` list, or a discovery page over the
  256,000-byte ceiling now reaches the model as `invalid_args` or
  `result_too_large` with `retryable: false`, the same envelope a failed tool
  call gets, instead of as untyped error prose.
- **Bridge-limit errors name the address, not the plumbing.** A host call over
  the QuickJS 256 KiB bound reported `connecta.__callNamespace` — the internal
  dispatcher every shortcut namespace shares — where it now reports the
  `connector.tool` address the program called.
- **An oversized program result is truncated once.** The over-cap notice is now
  sized so its *serialized* form fits the 24,000-character result cap.
  Previously the QuickJS path truncated in the child and again in the parent, so
  a very large result came back as a truncation envelope wrapped in a truncation
  envelope whose `totalChars` reported the inner envelope's length rather than
  the real size. Previews are somewhat shorter; `totalChars` is now the true
  serialized size of what the program returned.

## 0.9.1 — 2026-07-29

A code-mode routing release. Agents that needed an unknown address *and* a
dependent call used to spend two outer executions on it — one to search, one to
act. They now spend one: schema-bearing `connecta.search()` matches carry the
exact field names a dependent program needs, and `execute_code` says to search
inside the run rather than ahead of it. A deployment can ignore all of this
unless it runs code mode; nothing in the published surface, the nine base
meta-tools, or `search_tools` responses changed.

Measured against the previous release across 60 matched runs per arm with a
pinned model: the dependent one-pass route went 0/10 to 10/10, the intended
route 41/60 to 52/60, exact addresses and arguments 58/60 to 60/60, and outer
round trips fell 10.8%. Final-answer correctness stayed at 60/60 in both arms.
The trade is real and recorded rather than buried: agent *output* tokens rose
38.3% and non-cached host input 107.1%, both reproducing across replications,
while total agent input still fell 1.7%. Search performance is untouched —
10,000-tool warm-search p50 stays near 3 ms.

### Added

- **Schema key metadata in code mode.** `connecta.search()` matches that carry
  schemas also carry `inputKeys`, `requiredInputKeys`, and `outputKeys`. The
  names come from the same walk that renders the compact schema, so a top-level
  `$ref` resolves and an `allOf` composes instead of reporting an empty field
  list beside a schema that plainly lists fields. A schema that is not an object
  shape — a union, an array, an unresolvable `$ref` — gets no lists rather than
  empty ones: absent means "read the schema", where `[]` would claim the tool
  takes no fields. A program that wants the bytes back passes
  `includeSchemaKeys: false`.

### Changed

- **`execute_code` routes dependent unknown-address work in one execution.**
  Its description, the server instructions, and the usage guide agreed on the
  two-round-trip pattern; they now agree on the one-pass one, and still send
  search-only and single-call work to `search_tools` and `call_tool`.
- **The dependent example names its fields.** It previously indexed
  `requiredInputKeys[0]`, which is a positional guess in a description that
  forbids guessing, and worked only because the benchmark's tool has exactly
  one required key.

### Fixed

- **The workflow-by-id benchmark fixture no longer contradicts its own
  prompt.** It asked for "the integration's JSON result" while naming a
  projection of it, so no answer satisfied both readings and a wording defect
  scored as a routing failure.

## 0.9.0 — 2026-07-29

Connecta now speaks the 2026-07-28 MCP revision on both sides while retaining
its legacy compatibility floor (#176). Nothing breaks for deployments:
Connecta's exports, configuration, connector definitions, meta-tool surface,
and its own stateless `/mcp` behavior are unchanged. Deployments can ignore the
wire revision entirely unless they imported or pinned transitive MCP SDK
internals; those internals moved from the v1 monolith to the exact-pinned v2
client and server packages.

This is alignment and compatibility work, not a state-management rewrite. The
new spec arrived at Connecta's existing stateless server design. Modern clients
now negotiate without `initialize`, while legacy clients remain served.
Stateful legacy *downstreams* still require Connecta's explicit session DELETE:
tests confirm SDK v2 client close does not make it redundant.

### Added

- **Modern/legacy version negotiation and cache metadata.** Modern
  `tools/list` results declare a one-hour private cache lifetime; the legacy
  initialize path and session headers remain supported.
- **Issuer-bound downstream OAuth storage.** Registrations and tokens are
  stored with the validated authorization-server issuer. A changed issuer
  advances the existing generation fence before the SDK starts a fresh grant;
  pre-upgrade credentials bind in place on their first validated read.
- **A complete in-repo disposition of the revision** in
  [`records/mcp-2026-07-28.md`](https://github.com/zackbart/connecta/blob/main/records/mcp-2026-07-28.md),
  including the declined and gated surfaces.

### Changed

- **Downstream multi-round-trip results fail loudly instead of being
  misread as complete.** `call_tool`, `batch_call`, and the `execute_code` host
  boundary preserve the non-retryable `input_required_unsupported` code.
  Passthrough remains gated until a real host and downstream establish the
  resumed-call contract.
- **Browser CORS allows the modern `Mcp-Method` and `Mcp-Name` request
  headers.**
- **JSON Schema 2020-12 compatibility is pinned by exotic-keyword discovery
  and validation coverage.**

## 0.8.1 — 2026-07-29

0.8.1 hardens agent routing, response efficiency, and credential recovery while
making deployment boundaries the audience-scoping model. It removes toolkits
and proactive credential liveness probing: deployments still using either
retired configuration must migrate, and stale configuration fails at startup
instead of silently widening access. Deployments that use neither retired
feature need no configuration or storage migration; orphaned credential-health
records and old toolkit columns can remain unused.

Against the pre-0.8.1 release-audit baseline, all 21 task scenarios still pass,
discovery remains at 89.7% top-1 accuracy and 100% positive/default-page recall,
and discovery mean precision improves from 46.4% to 73.5%. The same 55 round
trips take 225.6 ms versus 228.4 ms of summed local-call latency (effectively
flat). Definition tokens move from 2,164 to 2,174 and request tokens from 1,144
to 1,145, while response tokens fall from 68,765 to 16,343 (-76.2%) and the
complete measured surface falls from 72,073 to 19,662 tokens (-72.7%).

### Added

- **A current-version release audit and independently authored discovery
  holdout** (#189). It exercises every meta-tool, destructive routing, OAuth
  and static-credential recovery, result paging, client compatibility, and the
  payload-free activity invariant on Node 20 and 22. Its evidence stays under
  `eval/` and is excluded from the published package.

### Changed

- **Lexical discovery ignores conservative conversational framing and defaults
  to eight results instead of 25** (#190). Action terms such as `get`, `list`,
  `search`, `find`, and `create` remain significant; cleanup that removes every
  term falls back to the original query. Explicit `limit` still supports up to
  100 results, and `total`, `hasMore`, and `nextOffset` preserve complete
  pagination. On the holdout, mean results fall from 14.0 to 2.853 and negative
  false positives from 80% to 20%, without losing positive or default-page
  recall.
- **`execute_code` is advertised only with a configured live executor** (#193).
  The existing capability boundary is now explicit in instructions,
  documentation, and regression coverage: deployments without code mode expose
  the nine base meta-tools; deployments with it expose ten.
- **The `usage` guide is slimmer and fetched on demand** (#194). The
  `skills` meta-tool and per-connector guide delivery remain unchanged, while
  the generic guide drops redundant examples and keeps only routing, probe,
  recovery, and code-mode rules. Server instructions now recommend fetching it
  when the routing workflow is unfamiliar instead of once per task.
- **Structured results now serialize compactly in text compatibility content**
  (#191). `structuredContent` remains the canonical full-fidelity object and
  `content` remains complete JSON for text-only clients, but indentation no
  longer inflates discovery, call, paging, batch, authorization, or code-mode
  responses. Replacing the compatibility copy with a summary remains deferred
  until host-forwarding measurements justify departing from MCP's compatibility
  guidance.
- **Credential recovery has one agent-facing route** (#192).
  `auth_required` errors now name the connector, failed operation, recovery
  class, `authorize_connector` call, operator handoff, and retry. Calling
  `authorize_connector` returns `recovery: "oauth"`, `"operator_config"`, or
  `"unavailable"`; static handoffs expose only declared field names and
  guidance plus the Clerk-protected `/credentials` URL, never credential
  values. A missing `credentials.encryptionKey` now boots with an explicit
  unavailable recovery state instead of preventing the deployment from
  explaining the problem.
- **Toolkits are removed** (#178). `ConnectaConfig.toolkits`, toolkit bindings
  on `bearerToken` and `clerkAuth`, `?toolkit=` routing, scoped registries, and
  the operator UI's toolkit projection no longer exist. Passing `toolkits` or
  `unscoped` to any of those construction surfaces throws instead of silently
  widening access, and an `/mcp` request still carrying `?toolkit=` — a URL
  minted before the retirement — gets an explicit 404 naming #178, never a
  silent widening to the full registry.
- **Activity events no longer carry `toolkitId`.** The Worker D1 example drops
  its `toolkit_id` column; existing columns may be left in place unused.
- **Proactive credential liveness is removed** (#179), reverting the feature
  introduced in #24. `credentials.health`, legacy `credentialHealth`,
  `Connecta.checkCredentials`, scheduled sweep wiring, persisted verdict reads
  and writes, and `credentialCheck` response/UI fields no longer exist.
  Operator-triggered credential tests and local stored-shape drift detection
  remain. A drifted connector now reports `auth_required` directly from the
  drift check — `list_connectors` with `probe: true` and `/ui/data` no longer
  live-probe a connector whose stored credential cannot be consumed anyway.
  Existing `credhealth:*` KV records are harmless orphaned data: they are
  never read or rewritten, and no cleanup migration runs.

### Fixed

- **Missing credential-vault configuration now fails at use with a typed,
  actionable recovery envelope** (#192) instead of preventing the deployment
  from starting before an agent or operator can diagnose it.

## 0.8.0 — 2026-07-28

0.8.0 is consolidation before capability growth (#157): the semantics that were
independently implemented across call paths — invocation, catalog access,
discovery bounds, timeouts — now live in shared services, the oversized modules
(`server.ts`, the operator UI) are split into typed, tested units, and the dev
loop gained correctness-only linting, an unused-code gate, strict indexed and
optional property checks, and an automated Workers test-partition guard. A
deployment can take this release without touching its config: entrypoints,
options, storage formats, and the tool surface are unchanged. The docs were
restructured — the old numbered manual is retired in favor of a terse
[former ethos](https://github.com/zackbart/connecta/blob/main/decisions/0001-ethos-verdict-table.md) and stub guides in `documentation/` — and the
temporary `@hono/node-server` override is gone now that the SDK (1.30.0)
depends on a patched version upstream.

### Added

- **The former ethos document** — what connecta is, what it refuses to be, a decisions table,
  and the invariants, each enforced or reviewer-owned (#175, PR #180). CI caps
  its length; terseness is the point.
- **Route-contract and operator-UI browser tests** pinning server behavior
  before extraction (#148 PR #168, #149 PR #169).
- **Automated Workers test-partition guard** — every suite must be classified
  portable or Node-bound, with a reason (#150, PR #161).

### Changed

- **Tool invocation and catalog access are shared services** used by direct,
  batch, and code-mode paths alike (#144, PR #162); code-mode dispatch is lazy
  (#145, PR #163); catalog discovery is deduplicated and bounded (#146,
  PR #164); persisted catalogs are chunked with bounded I/O (#147/#167,
  PRs #166/#172).
- **`server.ts` is a composition root** over extracted route modules (#148,
  PR #170); the operator UI is typed, bundled browser source (#149, PR #169).
- **Strict indexed access and exact optional property types** are on across
  src and tests (#151, PR #181); Oxlint correctness and Knip unused-code gates
  run in `npm run check` (#155, PR #171).
- **`@modelcontextprotocol/sdk` 1.30.0** with the `@hono/node-server` override
  removed (#40, PR #174).
- **Docs restructure** — `docs/` retired; `README.md` is a short overview and
  per-subsystem guides will be rewritten in `documentation/` (#175, PR #180).
  Toolkits (#178) and proactive credential liveness (#179) are recorded as
  retired decisions; their code remains in this release pending removal.

### Fixed

- Nothing user-visible; behavior-preserving consolidation throughout.

## 0.7.9 — 2026-07-28

0.7.9 adds opt-in, connector-scoped admission for downstream tool calls. Direct
calls, batch children, and code-mode host calls to the same connector now share
one per-runtime limiter, including through toolkit-scoped views. Connectors
without a `callAdmission` policy behave as before. Dependencies, storage
formats, and package entrypoints are unchanged.

The policy is exact within one Node process or Worker isolate. Concurrency
limits fully contain one request's fan-out; rolling budgets remain best-effort
across multiple isolates, replicas, or restarts. This release deliberately
does not add a distributed coordinator.

### Added

- **Connector-scoped downstream admission** (issue #138, PR #143).
  `api()`, `remoteMcp()`, and custom connectors accept a plural-ready
  `callAdmission.rules` policy. The single rule supported today can bound
  concurrency, queue size and wait, and rolling-window calls, optionally
  partitioned by a bounded operator-derived key.
- **Payload-free admission telemetry.** `/health` reports connector aggregates
  for live partitions, active and queued calls, admission outcomes, and queue
  waits without exposing partition keys, arguments, or results.
- **Explicit cancelled Activity outcomes.** Caller cancellation is represented
  separately from provider errors and timeouts in the public Activity event
  union, the operator UI, and the Worker D1 example.

### Changed

- **Retries reacquire admission per attempt.** Backoff does not retain a
  concurrency permit, and each actual retry consumes a fresh rolling-budget
  entry. Short proactive `rate_limited` windows continue to use the existing
  safe retry contract.
- **Queue and connector deadlines are separate.** `queueTimeoutMs` bounds only
  permit wait; the per-attempt tool deadline begins after admission.
  `diagnostics: true` reports the phases separately as `admissionMs` and
  `connectorMs`.

### Fixed

- **Caller cancellation no longer retries an abandoned attempt or degrades
  connector health.** A call already cancelled avoids connector dispatch.
  Queued cancellation still releases its place without spending a
  rolling-budget entry, while active cancellation releases its permit and
  records a non-retryable `cancelled` result.

## 0.7.8 — 2026-07-28

0.7.8 makes dependency-free tool discovery recover from natural-language
queries that contain more related terms than one catalog entry covers, and
closes the aggregate result-size gap in `batch_call`. Small batches, exact and
all-term search ranking, empty-query browsing, dependencies, storage formats,
and package entrypoints are unchanged.

Existing deployments gain an independent 100,000-byte final batch-envelope
boundary. Set `calls.maxBatchResultBytes` to another whole positive byte count
when needed. When the boundary is crossed, successful payloads move behind the
existing `get_result` page handle while ordered success/failure outcomes and
bounded failure details remain inline.

### Added

- **An independent aggregate batch-result cap** (issue #139, PR #141).
  `calls.maxBatchResultBytes` defaults to 100,000 bytes, is validated with the
  ordinary result-cap rules, and applies after every child's global or
  connector-level guard. The exact serialized `{ results, durationMs }`
  envelope is stashed in the existing toolkit-aware result store and pages with
  the same byte offsets and UTF-8 invariants as ordinary guarded results.

### Changed

- **Lexical tool search recovers from over-specified queries** (issue #137,
  PR #140). Exact, prefix, and all-term ranking remains the first stage. Only
  when an entire scoped search has no match does dependency-free fallback rank
  partial matches by term coverage, tool-name coverage, and stable catalog
  order, marking the response with `matchMode: "partial"`. The behavior is
  shared by `search_tools` and code mode's `connecta.search`; no-overlap
  searches remain empty.

### Fixed

- **`batch_call` can no longer multiply the inline result boundary by child
  count** (issue #139, PR #141). The complete final envelope is measured before
  emission. Oversized batches return a compact ordered outcome summary plus a
  `get_result` handle, with partial failures still visible inline and successful
  data available through paging. Below-cap batches retain their prior response
  shape.

## 0.7.7 — 2026-07-27

0.7.7 gives operators explicit downstream OAuth lifecycle controls, makes
Activity identities useful without weakening their privacy boundary, and
hardens persistent connector state against reset and cleanup races. The
Connections page now reports the installed Connecta package version rather than
the deployment's configurable MCP server version. There are no dependency or
package-entrypoint changes.

Deployments using the optional Worker D1 Activity example must add its nullable
`actor_namespace` column before deploying the updated writer; the example
README includes the `ALTER TABLE` migration. Existing rows remain valid legacy
events and fail closed when their identity directory is ambiguous.

OAuth epoch fencing and disconnect are immediate on read-after-write-consistent
storage. Cloudflare Workers KV is eventually consistent, so another location
may temporarily observe the prior epoch or grant; deployments requiring
immediate global disconnect or rotation should use a strongly consistent
adapter such as a Durable Object. Legacy unsuffixed OAuth values require no
migration and remain readable until the first intentional reset. Complete
physical erasure can require operator-side backend prefix cleanup because the
three-method storage seam cannot enumerate keys.

### Added

- **Operator-managed downstream OAuth disconnect and reconnect** (issue #122,
  PR #134). Eligible unrestricted Clerk operators receive same-origin
  Connections controls backed by a durable disconnected epoch. Passive status,
  tool, and UI probes cannot restart consent; only explicit reconnect can
  replace that epoch. Bearer and toolkit-restricted identities remain refused,
  unusable authorization URLs fail closed, and request-owned connector scopes,
  catalogs, health, and toolkit state are refreshed after mutations.
- **Friendly, provider-scoped Activity identities** (issue #124, PR #135).
  Authorized reads may resolve a stored actor through its admitting identity
  directory; Clerk prefers full name, verified primary email, then username.
  Labels are display-only and never persisted or trusted from storage. The UI
  retains a namespace-qualified stable ID, while lookup concurrency, retained
  state, cache size, and page latency remain bounded. Legacy events resolve
  only when one directory is unambiguous.

### Changed

- **Connections reports the installed npm package version** (PR #133). Its
  header now uses the build-asserted Connecta package version rather than the
  configurable deployment/MCP `serverInfo.version`.

### Fixed

- **Persistent connector state is fenced across reset, replacement, and
  cleanup races** (issue #130, PR #132). Downstream OAuth uses epoch-specific
  physical namespaces, one authoritative reset transition, immutable cleanup
  lineage, and one provider per connection attempt so stale callbacks, writes,
  and deletes cannot affect replacement credentials. Catalog invalidation is
  serialized with persisted refreshes, transient OAuth cleanup is retried, and
  Node file-storage pruning occurs only on later mutations so a read cannot
  overwrite a newer value from another instance.

## 0.7.6 — 2026-07-27

0.7.6 gives every runtime an explicit MCP memory-pressure boundary and closes
three Node code-mode failure-reporting and transport gaps. Ordinary requests now
stop at a bounded FIFO before auth and per-request server construction, while
code mode retains a separate smaller pool and health/UI capacity remains
reserved. Existing deployments gain conservative admission defaults; operators
may tune the active count, queue, wait deadline, and retry hint. Node deployments
also get actionable missing-child guidance, bounded stderr context when a
QuickJS child exits abnormally, and transport-aware log truncation that
preserves successful results. There are no dependency, storage, or package
entrypoint changes.

### Added

- **Bounded request admission and observable backpressure** (issue #85,
  PR #129).
  `/mcp` defaults to 16 active requests and 32 queued for at most five seconds.
  Overflow returns HTTP 503 plus a stable JSON-RPC `server_overloaded` error and
  `Retry-After`; queued cancellation removes the caller immediately, response
  completion/error/cancellation releases exactly once, and shutdown rejects
  queued/new work before draining active requests. `/health` reports
  payload-free bounds, active/queued counts, rejection/cancellation totals, and
  queue-wait observations while operator routes bypass the MCP pool.
- **Separate fallback admission for one-method code executors.** Executors that
  do not implement `acquire()` receive a default 2-active/8-queued pool.
  Already-bounded executors keep their own limits, and the built-in QuickJS pool
  now exposes the same health snapshot.
- **A split-process real-TCP load/soak harness** (`npm run load:admission`) for
  the 100/500/1,000/5,000-call matrix and a repeated 15,000-call soak, recording
  verified outcomes, throughput, p50/p95/p99, server-only peak/RSS-after-GC,
  and live heap without turning host-specific numbers into CI assertions.

### Fixed

- **Abnormal QuickJS child exits now include bounded stderr context** (issue
  #118, PR #126). The parent retains only the most recent 8 KiB, waits for stdio
  to close so final crash output is available, and includes the tail in startup
  and runtime exit diagnostics without allowing stderr to grow unbounded.
- **Missing QuickJS child files fail before `fork()` with an actionable error**
  (issue #119, PR #127). The message names the exact expected
  `quickjs-child.js` path and tells bundled Node deployments to externalize
  `@zackbart/connecta` or its `quickjs` subpath so the published child file
  remains on disk.
- **QuickJS log truncation now budgets the bytes used by the complete IPC
  transport** (issue #120, PR #128). The existing entry and character caps
  remain, with an additional 512 KiB allowance measured after both JSON
  encodings and space reserved for the truncation marker, preventing
  escape-heavy logs from displacing an otherwise valid result in the 1 MiB
  child-message envelope.

## 0.7.5 — 2026-07-27

0.7.5 makes the deployable Cloudflare Worker starter match Connecta's
pay-as-you-opt-in runtime behavior. The default config now runs on Workers Free;
accounts that want sandboxed `execute_code` add one paid Worker Loader binding,
and the existing optional `env.LOADER` wiring turns code mode on without a
source edit. There are no package API or runtime changes.

### Changed

- **The Cloudflare Worker starter is now free-tier compatible by default.**
  Its Worker Loader binding is an explicit paid-plan opt-in: adding that one
  Wrangler block makes the already-optional `env.LOADER` register
  `execute_code`, while leaving it absent serves the nine base meta-tools from
  the same TypeScript. The Worker example, package README, and code-mode
  reference now document the binding-as-switch pattern, plan requirement, and
  deployment-owned `@cloudflare/codemode` install together.

## 0.7.4 — 2026-07-27

0.7.4 moves the built-in QuickJS executor out of the HTTP-serving process. A
runaway guest used to occupy Node's event loop for its entire wall budget —
health checks, ordinary tool calls, timers, and shutdown all waited behind it.
Guest code now runs in a bounded pool of replaceable child processes behind
FIFO admission, so the serving thread stays responsive regardless of what the
model wrote, and a WASM abort or interpreter OOM kills a disposable child
instead of the server. Deployments without an `executor`, and Workers
deployments on `DynamicWorkerExecutor`, can take this release without reading
further — the nine base meta-tools and every package entrypoint are untouched.
Node code-mode deployments should note two intentional guest-visible changes:
synchronous guest CPU gets its own 250 ms default budget separate from the
30 s wall clock, and connector namespaces are lazy proxies, so
`Object.keys(github)` is empty and an unknown function fails through the host
bridge rather than at property access. Neither grants any authority.

### Added

- **QuickJS child-process pool with bounded admission** (issue #83, PR #116).
  `quickJsExecutor()` gains `cpuTimeMs`, `concurrency`, `maxQueueSize`, and
  `queueTimeoutMs` beside the existing wall/memory/stack caps. Admission is
  acquired before provider construction, so queued calls retain no catalogs or
  request-scoped closures; overflow and queue expiry return the stable,
  retryable `executor_overloaded` error with `retryAfterMs`, and cancellation
  and shutdown report `executor_cancelled` / `executor_closed`. Every
  parent/child IPC envelope is byte-bounded, the parent treats child messages
  as untrusted input, and a wall timeout retires the child on a structural
  flag rather than error text a guest could fabricate.
- **`Connecta.close()`** drains and releases executor resources, idempotently.
  The Node `listen()` adapter calls it the moment graceful shutdown begins, so
  sandbox children stop holding open the very requests shutdown waits on.
- **`AdmittingExecutor` and `ExecutorLease`** extend the one-method `Executor`
  seam for bounded executors. The lease carries execution so an
  already-admitted caller cannot acquire twice and deadlock a pool of one;
  `DynamicWorkerExecutor` remains structurally compatible unchanged.
- **HTTP client disconnects now cancel in-flight work** in the Node adapter:
  the abort propagates through the Web `Request` into `execute_code` catalog
  construction, queued admission, host calls, and the running child.

### Fixed

- **Downstream session termination gets a realistic acknowledgement window and
  an operator-visible failure signal** (issue #96, PR #117). Probe callers
  retain their 100 ms teardown cap while the headers-only `DELETE` gets one
  second for a cross-internet round trip; Workers keep that bounded tail alive
  with `waitUntil`. Refusals and transport failures now warn through the
  deployment logger, and expiry is reported honestly as unacknowledged because
  the downstream may still complete a request that was already sent.

## 0.7.3 — 2026-07-27

0.7.3 is the first published package after 0.7.1. It consolidates the
unpublished 0.7.2 candidate with the hardening and operator work that followed:
catalog deadlines and authorization recovery, session-safe operator pages,
terminal probe and QuickJS cleanup, decisive credential-shape drift, stronger
documentation checks, and a read-only toolkit map. There are no dependency,
configuration, storage-schema, or breaking TypeScript changes. The authenticated
`/ui/data` response gains one additive `toolkits` array; existing fields and
package entrypoints are unchanged.

### Added

- **Connections shows the configured toolkit views** (PR #112). Unrestricted
  operators can inspect connector membership, tool inclusions/exclusions,
  currently loaded effective tool counts, and copyable scoped MCP URLs without
  gaining any mutation or persistence path. Toolkit-restricted identities still
  cannot enumerate deployment-wide data, the open HTML shell remains data-free,
  and config-only toolkit descriptions never leave the server.

### Changed

- **Discovery deadlines now govern the catalog work, not only the caller's
  wait** (issue #98). `list_connectors`, `search_tools`, and `describe_tools`
  pass `discovery.probeTimeoutMs` into a full downstream `tools/list` walk.
  Expiry cancels the in-flight page where the transport supports it and prevents
  another page from starting; existing tool/page bounds remain as backstops,
  partial catalogs are never published, and the last complete stale catalog
  remains eligible.
- **`nextCursor: null` is accepted as end-of-pagination** (issue #99). This
  narrow compatibility concession treats the common JSON null spelling like an
  absent cursor while preserving empty string as a real cursor and retaining
  the SDK's validation for every tool and other result field.

### Fixed

- **Authorization expiry is classified consistently across a catalog walk**
  (issue #97). A downstream 401 on any `tools/list` page now reports
  `auth_required` with the pending authorization URL, latches that verdict for
  the request scope, and never publishes the prefix collected before failure.
  Network, protocol, and malformed-page failures remain ordinary errors.
- **Operator pages clear stale identity data when Clerk changes in another tab
  or outside the page** (issue #92). Connector inventory, masked credential
  metadata and notices, activity rows, toolkit rows, and capability navigation
  are discarded together, and the next navigation fetches under the new session
  rather than repainting cached data.
- **The three operator routes handle HEAD and small navigation-state edges
  correctly** (issue #93). `/`, `/credentials`, and `/activity` return their GET
  headers with no HEAD body; Back/Forward focus stays visible while gated;
  credential notices clear on page changes; and credential controls use the
  same Clerk capability predicate as the mutation API.
- **Stored credential-shape drift is decisive on both status and calls** (issue
  #90). The fast connector inventory reports the existing `auth_required`
  replacement state instead of a stale `ok`, while `ctx.credential.get()` and
  `getAll()` reject the obsolete shape before returning any value. Generic
  failed health checks remain non-decisive, valid stored supersets remain
  readable, and replacement/removal remains the recovery path.
- **Probe teardown cannot be skipped or resurrect a closed request scope**
  (issue #91). Sibling work settles before shared teardown, cleanup no longer
  short-circuits on the first rejection, and a closed scope remains terminal.
  The formerly exported scope-borrowing option remains accepted as deprecated
  and ignored so the fix does not create a TypeScript compatibility break.
- **QuickJS host-result cleanup is deterministic under timeout and load**
  (issue #84). Settled bridge results are bounded, consumed exactly once, and
  released when execution completes or its deadline wins, preventing late work
  from retaining unobservable values.
- **The documentation guard catches the legacy syntax it was meant to prevent**
  (issue #94). Bare `§N` citations now fail on live source, docs, examples, and
  README surfaces—including extensionless files—while historical changelog
  entries remain explicitly exempt. Negative fixtures cover every structural
  invariant.

## 0.7.1 — 2026-07-27

0.7.1 is a security-and-bounds patch. It closes both redirect paths that could
let untrusted URL text choose an origin, and it puts hard request and response
ceilings around discovery. There are no dependency changes and no breaking
TypeScript changes. There is one intentional runtime hardening to notice:
`remoteMcp` now rejects downstream redirects by default. A deployment whose MCP
endpoint legitimately redirects within the same origin can opt into the new
`redirects: "same-origin"` policy; cross-origin redirects and HTTPS downgrades
remain impossible.

### Added

- **`remoteMcp` has an explicit downstream redirect policy** (issue #81).
  `redirects` defaults to `"none"`; `"same-origin"` follows at most five
  manually validated hops with deliberate 301/302/303/307/308 method and body
  semantics. Static headers and OAuth credentials never reach a cross-origin
  target, and policy failures are typed, non-retryable, and sanitized.

### Changed

- **Discovery requests and generated results are bounded** (issue #82).
  `search_tools` accepts at most 100 results, `describe_tools` accepts at most
  100 raw addresses, and both reject generated results above 256,000 UTF-8
  bytes. Compact, JSON-schema, value, and code-mode paths share the same policy,
  so alternate entry points cannot bypass it.

### Fixed

- **Inbound HTTP-to-HTTPS upgrades preserve the configured public origin**
  (issue #89). Protocol-relative, backslash, and control-character path forms
  can no longer turn the upgrade response into an open redirect; ordinary
  operator and private API paths still retain their path and query.
- **Downstream MCP redirects are validated before every target request**
  (issue #81). Redirect loops, excessive chains, scheme downgrades, origin
  changes, and credential-bearing URL targets now fail closed in both Node and
  Workers.

## 0.7.0 — 2026-07-27

0.7.0 is the surface settlement: one release that finishes moving connecta's
public shape so that it can stop moving. It arrives from two directions at once.
A controlled qualification pass against 0.6.1 (issue #86) measured four ways a
deployment could be worn down — an unbounded cache, an enumerable callback, a
session leak, and a credential that reports itself usable and then isn't — and
those are fixed here. Meanwhile the config surface had accumulated eleven flat
tuning fields, the reference manual had reached 2,600 lines, and the operator UI
was one page pretending to be three. Those are settled here too, and settling
them breaks things, which is the argument for doing it in one release instead of
spreading it across three.

**What breaks.** Three things, and each is a compile error or a loud refusal
rather than a behavior change you have to notice on your own. Every flat 0.6.x
tuning option is removed in favour of four grouped ones. A connector that
implements `finishAuth` without `verifyState` can no longer complete OAuth. And
`/`, `/credentials`, and `/activity` are now core-owned routes, so a connector
`handleRequest` that served any of them is shadowed. The first is mechanical:
`createConnecta` throws once, before it reads anything else, naming every legacy
path it found and its replacement.

**What a deployment can ignore.** The defaults and runtime behavior of every
config option are unchanged — only the paths moved. `/ui` bookmarks keep working
through a permanent redirect, and all 17 documentation anchors still resolve
even though the manual is now nine files. If you configure connecta with a
literal object, do not paginate a downstream MCP server, and write your own
connectors against `remoteMcp`/`api` rather than hand-rolling `finishAuth`, the
whole migration is a mechanical rewrite of one config block.

### Breaking

- **`ConnectaConfig` tuning is grouped by subsystem for 0.7.0** (issue #28).
  The flat 0.6.x options are removed rather than deprecated: TypeScript rejects
  them, and JavaScript callers get one fail-fast error from `createConnecta`
  listing every legacy own property it finds and its replacement. Supplying
  both an old and a new path is still an error; there is no precedence rule or
  compatibility alias. Migrate configuration as follows:

  | 0.6.x | 0.7.0 |
  |---|---|
  | `activity` | `activity.store` |
  | `activityReadGate` | `activity.readGate` |
  | `activityDeploymentId` | `activity.deploymentId` |
  | `credentialEncryptionKey` | `credentials.encryptionKey` |
  | `credentialHealth` | `credentials.health` |
  | `toolCacheTtlSeconds` | `discovery.catalogTtlSeconds` |
  | `persistToolCatalog` | `discovery.persistCatalog` |
  | `toolCatalogStaleSeconds` | `discovery.staleCatalogSeconds` |
  | `probeTimeoutMs` | `discovery.probeTimeoutMs` |
  | `defaultToolTimeoutMs` | `calls.defaultTimeoutMs` |
  | `maxResultBytes` | `calls.maxResultBytes` |

  For example:

  ```ts
  // 0.6.x
  createConnecta({
    connectors,
    storage,
    activity,
    credentialEncryptionKey: env.CONNECTA_CREDENTIAL_KEY,
    toolCacheTtlSeconds: 300,
    defaultToolTimeoutMs: 30_000,
    maxResultBytes: 50_000,
  });

  // 0.7.0
  createConnecta({
    connectors,
    storage,
    activity: { store: activity },
    credentials: { encryptionKey: env.CONNECTA_CREDENTIAL_KEY },
    discovery: { catalogTtlSeconds: 300 },
    calls: { defaultTimeoutMs: 30_000, maxResultBytes: 50_000 },
  });
  ```

  The defaults and runtime behavior of each option are unchanged. Connector
  definitions keep their per-connector `maxResultBytes`, and structural seams
  such as `storage`, `auth`, `connectors`, `toolkits`, and `executor` remain at
  the top level.
- **A connector implementing `finishAuth` without `verifyState` can no longer
  complete OAuth** (issue #62). Such a connector previously exchanged the
  authorization code with no CSRF guard at all — connecta had no way to
  establish that it had started the flow being completed. The callback now
  refuses with the same opaque 400 as every other refusal, exchanges no code,
  and logs one operator-grade line naming the connector and the missing hook.
  `verifyState` stays optional in the type system and is required in practice
  wherever `finishAuth` is present. The shipped `remoteMcp` OAuth provider has
  always implemented it, so this reaches hand-written connectors only.
- **`/`, `/credentials`, and `/activity` are now core-owned routes** (issue
  #57). They previously fell through to connector `handleRequest` and then to a
  404, so a connector serving any of the three is now shadowed without warning.
  `GET /` returns the operator shell where 0.6.1 returned 404, and non-GET on
  those routes and on `/ui` returns 405 rather than falling through.

### Added

- **`Connector.closeScope?(ctx)`** (issue #66) — an optional, best-effort seam
  for releasing whatever a connector opened for one scope. Called at most once,
  inside a fixed 100 ms completion window: a hook that is absent, throws, or
  never settles cannot replace, corrupt, or delay the result of the operation
  that triggered it. `remoteMcp` implements it, tearing down cached and
  half-open sessions and fencing late connection races. Connectors that do not
  implement it are unaffected.

### Changed

- **The operator UI is now a direct-linkable three-page set** (issue #57):
  Connections at `/`, Credentials at `/credentials`, and Activity at
  `/activity`. `GET /ui` remains as a permanent `308` compatibility redirect to
  `/`. The pages use semantic navigation, path-specific titles, direct
  load/refresh/bookmark and Back/Forward behavior, and the same restrained
  responsive connector-ledger design. They are three routes over one
  no-build-step client implementation, not copied applications.
- **Every canonical operator route serves the same open, data-free shell.** The
  nonce CSP, framing denial, referrer policy, HSTS behavior, content-type
  protection, URL gates, and escaping guarantees formerly attached to `/ui`
  apply equally to `/`, `/credentials`, and `/activity`. Deployment data remains
  behind the unchanged private APIs: `/ui/data`, `/ui/activity`, and
  `/ui/credentials/<connectorId>[/test]`.
- **Vault controls moved out of connector cards and into Credentials.**
  Connections remains read-only status; Credentials preserves Add/Replace/Test/
  Remove, masked metadata, stored-shape recovery, and live feedback without ever
  returning a secret. Its explicit capability states cover eligible Clerk
  operators, bearer-only sessions, missing vaults, and deployments with no
  credential slots without broadening the existing Clerk/user-id/toolkit/
  same-origin mutation boundary. Activity likewise renders an explicit
  not-configured state when `activity.store.list` is absent. OAuth result pages
  now return to `/`.
- **The reference manual is nine documents instead of one** (issue #61).
  `docs/documentation.md` had reached 2,600 lines; it is now a compatibility
  index that preserves all 17 `#N-…` anchors, so every existing deep link from
  the README, the examples, and source comments still resolves. The prose moved
  to `architecture`, `meta-tools`, `connectors`, `auth`,
  `storage-and-credentials`, `operations`, `code-mode`, `operator-ui`, and
  `toolkits`. A new `npm run check:docs` validates local links, fragments,
  heading slugs, and the legacy-anchor manifest, and runs first in
  `npm run check`. Contributor-facing only: the published package is unchanged
  and docs still ship in no tarball.

### Fixed

- **`clerkAuth`'s identity-decision cache is bounded at 1,024 identities per
  instance** (issue #70). It never evicted: every distinct identity that reached
  the gate was retained for the lifetime of the isolate. `allowedDomains` made
  that attacker-reachable on an open-signup Clerk instance, since an
  authenticated-but-denied identity is still a cache entry — 100,000 denied
  identities measured at roughly 11.96 MiB retained, with the oldest entry still
  present. Eviction is LRU, so a small active set stays hot, and the only thing
  evicting an entry can cause is a fresh check against Clerk: it can never turn
  a denial into an admission, and it cannot extend an allow past its TTL, since
  a cache hit re-inserts the same record rather than restamping it. The bound is
  deliberately fixed rather than an operator knob, and the ~60 s allow / ~30 s
  deny windows are unchanged.
- **`/oauth/callback/<id>` no longer lets an unauthenticated caller enumerate
  configured connector ids** (issue #62). 0.6.1 answered `404 Unknown connector
  "<id>"` for an id it did not recognise and a distinct 400 for a state
  mismatch, which made the callback a free directory of every connector a
  deployment had configured. Unknown ids, non-OAuth connectors, missing or
  mismatched state, an absent verifier, and a throwing verifier now return one
  byte-identical 400 — same status, same body, same headers. They also cost the
  same single storage read, so the clock cannot sort the ids the body refuses to
  name. That is cost equalisation rather than constant time, and the
  documentation says so and enumerates what stays distinguishable. The precise
  diagnosis moved to the operator log, bounded and escaped.
- **Probe-opened downstream MCP sessions are closed instead of abandoned**
  (issue #66). Credential-health sweeps, `list_connectors({ probe: true })`, and
  `/ui/data` each opened downstream sessions and left them for the provider to
  age out — measured at 200 probes opening 200 sessions and explicitly closing
  zero, made continuous by the periodic sweep. Closing now ends the session
  rather than merely dropping the local client: `remoteMcp` issues the
  specification's `DELETE` carrying `Mcp-Session-Id` *before* the close that
  would otherwise abort it, feature-detected and best-effort, while a stateless
  downstream issues none. A downstream that refuses, errors, or never answers is
  closed anyway. One consequence worth knowing: a probing `list_connectors` now
  runs on its own scope rather than the request's — it has to, since a request
  scope cannot be closed — so a request that probes *and* then calls the same
  connector opens two downstream sessions where it opened one. Per-request
  `/mcp` scopes are unchanged.
- **A credential stored under an older declaration no longer reports itself
  usable and then fails** (issue #69). `/ui`, the credential Test route, and
  credential health each interpreted the stored shape slightly differently, so a
  credential could render as configured and testable and then answer 409 with a
  misleading configure-first message. One pure classifier now answers for all
  three, and it asks about *containment* rather than equality: a stored set is
  fine as long as it holds every field the declaration currently names. A
  missing declared field is drift — which covers every case issue #69 reported,
  including a rename and a swap between the single-value and named shapes in
  either direction — and drift is never auto-migrated. Credentials keeps Replace
  and Remove and hides Test, the test route answers 409 without calling a hook,
  and health records an explicit error rather than a fabricated verdict, checked
  before the freshness gate so a stale `ok` cannot mask a redeploy. Leftover
  keys are explicitly *not* drift: dropping a field from a declaration leaves
  its secret in the vault, but every accessor keeps returning the right value
  and every call keeps working, so calling that drift would tell an operator to
  re-enter a credential that works and that many providers will not reissue in
  readable form. Credentials prints one non-blocking line naming the leftovers
  instead. A repeated drift verdict is charged to the freshness budget rather
  than rewritten on every sweep in every isolate.
- **A paginated downstream MCP server no longer loses everything after its
  first `tools/list` page** (issue #77). `tools/list` is cursor-paginated in the
  MCP specification and the SDK's `Client.listTools()` returns one page,
  `nextCursor` included, without following it. `remoteMcp()` called it once, so
  a downstream that paged its catalog was split in half without complaint:
  page-one tools were counted, searchable, describable and callable, and every
  tool after them appeared not to exist — missing from `list_connectors` counts,
  `search_tools`, `describe_tools`, and address resolution alike, with nothing
  in any log saying a page had been left behind. That is the wrong failure for
  a product whose premise is progressive discovery over large tool catalogs,
  since large catalogs are exactly the ones that paginate. A catalog refresh now
  walks the whole cursor chain on the same request-scoped client before the
  result is indexed. Cursors are handed back byte-for-byte and never parsed,
  rewritten, or persisted; an empty-string `nextCursor` is treated as *present*
  (pagination ends on an absent one, and a truthiness check there would truncate
  the catalog silently). A downstream that advertises no `nextCursor` is
  unchanged in both directions: one request, sent with no `cursor` param, and
  byte-identical tool definitions. Tools are deduplicated by name, first page
  wins, so an unstable cursor that overlaps pages cannot inflate `toolCount`,
  double a `search_tools` row, or churn the registry into a persistence write
  per refresh. A `nextCursor: null` — a common JSON idiom for end-of-pagination
  that the MCP result schema does not accept — is now reported as a named
  nonconformance instead of a raw Zod dump. Any page that fails fails the whole
  refresh rather than publishing a prefix, so the registry keeps serving the
  last complete catalog through its existing stale fallback.

  The walk is bounded on **tools**, not pages. A page ceiling is the wrong
  dimension — the server picks the page size, so N pages is N × a number
  connecta cannot observe, and the common conformant idiom of "advertise a
  cursor whenever the page came back full, then serve one empty page to
  terminate" means a well-behaved 10,000-tool server paging at 100 spends 101
  requests. So a refresh now fails immediately on a cursor handed back twice,
  fails on two consecutive pages that add nothing while still promising more
  (one is legal — that empty terminator), caps what it accumulates at
  `MAX_TOOLS` (100,000, the top of the catalog envelope issue #82 benchmarks),
  and keeps `MAX_TOOL_PAGES` (raised to 10,000) only as an unreachable runaway
  backstop. These bounds make an unterminating walk finite and report it as a
  connector error; they do not cancel one that a probe deadline has already
  abandoned, because `withTimeout` bounds the caller's wait rather than the
  work.

- **Downstream output-schema validation now covers every page of a paginated
  catalog, not just the last one** (issue #77). The MCP SDK's
  `Client.listTools()` rebuilds its output-schema validators and task-support
  sets from each page it receives, clearing them first — so walking the cursor
  chain left the request-scoped client validating the final page alone. A
  `call_tool` against any earlier-page tool then found no validator and
  silently skipped both the "declared an `outputSchema` but returned no
  `structuredContent`" check and the structured-content validation, and lost
  the required-task guard with them. Enforcement depended on which page a tool
  happened to land on. A completed walk now re-primes that cache once from the
  full aggregated catalog; a test asserts the pinned SDK still provides the
  method it reaches for, so a future bump fails CI rather than quietly
  restoring the gap.

## 0.6.1 — 2026-07-26

A patch release: three bug fixes and a documentation overhaul. No new
configuration, no new exported types, no change to the published API surface —
`ConnectaConfig` and every type are byte-identical to 0.6.0. Nothing here is
breaking. But two of the fixes *withdraw* behavior a deployment could have been
relying on by accident, and in both cases withdrawing it is what the fix is, not
a decision taken alongside it:

- **A `uiAuth.signInUrl` or `signUpUrl` that is not an absolute `https:` URL is
  now dropped** rather than handed to `Clerk.load` (issue #56). Relative paths,
  `http:`, protocol-relative, `javascript:` and `data:` values all fall together,
  under the same gate `frontendApiUrl` has always passed. A rejected value reaches no part of the rendered page: the key is
  simply absent from `/ui`'s inline `AUTH` object, so Clerk falls back to its own
  default exactly as it does for an unset field, and `/ui` still renders and
  still signs operators in. Construction logs one warning naming each dropped
  field. What belongs in these fields is a hosted Account Portal address
  (`https://accounts.<domain>`, `https://<slug>.accounts.dev`), so a deployment
  that noticed this at all was pointing operators at a sign-in page connecta does
  not host.
- **The declared credential shape now picks the credential test hook, on every
  surface** (issue #55). Two of the four shape/hook combinations change behavior.
  A **single-value `credential` declaring both hooks** now runs
  `testCredential(value)` with the raw string, where the test route previously
  preferred `testCredentials` and handed it the vault's reserved `{ value }` map
  — the single-value hook now receives the string it was written to expect
  instead of a one-entry map named after a storage detail. A **single-value
  `credential` declaring only `testCredentials`** is no longer tested or probed
  at all: /ui renders no Test button, a direct POST answers 400 naming the
  mismatch, `createConnecta` warns at construction, and the liveness sweep added
  in 0.6.0 reports it `not_checkable` instead of calling a hook with a shape its
  connector never declared. Both of those are the fallback order that *was* the
  bug, so there is no version of this fix that preserves them. Named `fields`
  with `testCredentials`, or with both hooks, behave exactly as they did.

One textual delta reaches every deployment and no configuration turns it off, so
anything snapshotting agent-facing error text will diff: `resolveSkill`'s two
`Available:` branches now say `Available skills:` like the other three (issue
#50).

The docs are substantially reorganized, and one of the changes ships to npm:
readers of the package page get a completely different README. See Changed. The
next intentional breaking release stays reserved for issue #28.

### Changed

- **The README is rewritten around the problem connecta solves** (345 lines to
  196). It had become a condensed reference manual — roughly 60% code blocks and
  option tables, every one of them duplicated in `docs/documentation.md` or
  `examples/` — with a single paragraph explaining why connecta exists. npm
  readers see only this file, so it was the worst place for the duplication and
  the best place for the argument. It now runs as prose: the context-window and
  per-client configuration costs of connecting an agent to N MCP servers, what
  connecta does about them, why it is shaped the way it is (config as code, a
  server-side credential vault with liveness checks, fail-closed read-only,
  toolkits and who is admitted to them, payload-free activity, a read-only
  operator dashboard), when *not* to use it, one minimal Node quickstart, and
  links out. Removed from it and unchanged in `docs/` and `examples/`: the
  nine-row signature-level meta-tool table (the nine names now appear in prose
  with their purposes), the Worker quickstart, and the toolkits, code-mode,
  credentials, activity and branding blocks with their option semantics.
  **Links out of the README are now absolute GitHub URLs**, because `docs/` does
  not ship in the package and relative links are dead on npmjs.com. This is the
  only change in the release that reaches npm as content rather than code.
- **`docs/design.md` is retired into a new `docs/decisions.md`.** design.md was
  mostly a worse copy of documentation.md, and it had gone stale in at least one
  load-bearing way: it claimed the Clerk adapter passes `authorizedParties:
  [connectaOrigin]` to `authenticateRequest`. It does not, and must not — OAuth
  access tokens may be JWTs with no `azp` claim, and Clerk rejects `azp ===
  undefined` when that option is set, so passing it would reject every MCP
  client; the `azp` pin is applied by hand after verification, for session tokens
  only. decisions.md records that as a **rejected alternative** rather than
  repeating the wrong version. It answers two questions documentation.md does
  not: "may I build X?" (non-goals, rejected alternatives) and "must my change
  preserve Y?" (invariants) — collecting the invariants documentation.md states
  but never gathers as pointers rather than duplicated prose, alongside the four
  that lived only in design.md: no runtime admin, nothing request-bound surviving
  a request, single tenant, and fail-closed read-only. Two facts moved into
  documentation.md §13 instead, next to the code they explain. Inbound references
  in the README, documentation.md and the Docker example follow; **any external
  link to `docs/design.md` is now dead**, and the 0.x CHANGELOG mentions of it
  stay as historical record. The credential-test invariant added by issue #55
  also gained the qualifier §17 already carried: a connector whose shape and hook
  mismatch carries no verdict *from a credential hook*, but is still probed
  through `status()` if it declares one, since that question never involves the
  shape.
- **CLAUDE.md is an agent brief rather than a policy stub.** It now states what
  gates "done" (`npm run check`, and what that runs), the two-document map
  (documentation.md as reference manual, decisions.md as non-goals and
  invariants) with the warning that its section numbers are linked from source
  comments, the two CI-enforced boundaries that are invisible from inside a
  single file (import-graph purity, the published surface) as where-new-code-goes
  guidance, the `WORKERS_SUITES` allowlist trap that silently skips a portable
  suite left out of it, and the commit, CHANGELOG and release conventions. The
  roadmap-lives-in-GitHub-issues policy is unchanged, verbatim.

### Fixed

- **One rule decides how a credential is tested, and three copies of it no
  longer disagree** (issue #55). `/ui` offered a Test button from the mere
  presence of a hook (`testCredential || testCredentials`); the test route made
  its own different choice — prefer `testCredentials`, else `testCredential` on
  the vault's reserved `value` field; and 0.6.0's credential-health prober added
  a third copy of that same preference order. They disagreed in both mismatch
  shapes, and the visible bug was the ugliest one: a connector declaring named
  `credential.fields` with only `testCredential` answered **409 "configure the
  credential before testing it" on a fully configured credential**, blaming the
  operator for connecta's own hook selection. `credentialTestRule` in
  `src/credentials.ts` is now the single source of truth — `buildUiData`'s
  `testable` flag, the test route's hook selection, the credential-health
  prober's `testHookFor`/`isCheckableConnector`, and a new construction-time
  warning all read it, so they cannot drift apart again. **The declared shape
  picks the hook and the other one is never substituted**: named fields are
  tested by `testCredentials` with the whole set, a single value by
  `testCredential` with the raw string. A connector implementing only the
  mismatched hook is not testable rather than testable-by-accident — no button, a
  400 sharing its wording with the boot warning, and `not_checkable` to the
  prober, which carries no verdict rather than an invented one (handing
  `testCredential` a `value` that named fields never wrote would test the empty
  string and record a confident `auth_required` about a credential nothing
  examined). `status()` is unaffected: a mismatched connector that implements it
  is still probed through it. The two behavior deltas this produces are stated
  above. Recorded as an invariant in `docs/decisions.md`, and stated in
  documentation.md §4, §7, §14 and §17.
- **`uiAuth.signInUrl` and `signUpUrl` are gated like every other URL that
  reaches the browser** (issue #56). They were the residual — operator config
  that arrives in the page as a *navigation target* rather than an attribute, so
  no gate covered them and §14's URL-position invariant had to be read with an
  exception beside it. Both are serialized into `/ui`'s inline `AUTH` object and
  handed to `Clerk.load`, which navigates to them when an operator signs in. They
  now pass the same gate `frontendApiUrl` does, so `isSafeScriptSrcUrl` — named
  for the one position it used to guard — becomes `isSafeHttpsUrl`, one predicate
  for all three `uiAuth` URLs. Absolute `https:` only, for the typed fields as
  for the derived one: the loose carve-outs buy nothing real, since `http:` would
  carry a sign-in over cleartext and a path relative to this origin is
  meaningless because connecta hosts no sign-in page of its own. The drop warning
  decides "did the operator mean to supply this?" through the same `isSetUrlValue`
  helper `branding` uses, so a blank-string or falsy non-string value cannot warn
  on one path and stay silent on the other. **§14 now states the invariant over
  every URL position — attribute and navigation target — with no carve-out left.**
- **`resolveSkill` enumerates its list under one label** (issue #50). Three
  branches said `Available skills:` and two said `Available:`, so which one an
  agent saw depended on the branch it hit rather than on any difference in
  meaning. Agent-facing error text is interface, and two labels read as two
  concepts where there is one. Both stragglers now say `Available skills:`, and a
  test walks all five error branches so reverting any one of them fails.

## 0.6.0 — 2026-07-26

A feature release that makes two of 0.5.0's mechanisms protective rather than
merely organizational. Toolkits gain an identity binding, so a credential opens
the view its team was given and nothing else; connector status gains a proactive
credential liveness layer, so an expired downstream token shows up as
`auth_required` before an agent's call trips over it; and `clerkAuth` gains an
email-domain allowlist. Eight fixes on the result path and the diagnostic
surfaces sit underneath them. Nothing here is breaking — every new config key is
optional and every new type is additive — but this release is *not* runtime-inert
for a deployment that declares none of them, and the deltas are worth reading
before upgrading:

- **MCP-mode truncation now measures what it truncates.** A `kind: "mcp"`
  connector's result whose size falls between the old text-only measure and the
  serialized envelope came back inline in 0.5.0 and now truncates, pages, and
  reports `totalBytes` in envelope bytes (issue #43, below). It is deliberate,
  and it is the one change on the result path that a deployment can notice
  without changing any configuration.
- **A handler returning `undefined` renders as the text `undefined`** under
  `resultMode: "mcp"`, where 0.5.0 emitted a `TextContent` block with no `text`
  at all (issue #42). Every serializable return is byte-identical.
- **The cheap status path reports more failures.** `list_connectors({ probe:
  false })` now reads `error` for a connector whose *catalog* load keeps failing
  (issue #46) and `auth_required` when a background liveness check found the
  stored credential dead (issue #24). Both are the fix; both mean a connector
  that read clean in 0.5.0 while being broken now reads broken.
- **Credential liveness checks are on by default.** A deployment holding an
  operator-managed `credential` or a downstream OAuth grant begins making
  liveness calls — its own `testCredential(s)` hook, or the OAuth
  `status(ctx)` refresh — piggybacked on authenticated `/mcp` and `/ui/data`
  traffic, at most one per connector per 15 minutes. No downstream *tool* is
  ever called and no catalog is fetched. Setting `credentialHealth.onRequest`
  to `false` turns that trigger off; the explicit `checkCredentials()` call
  stays available.
- **Three textual deltas that no configuration turns off**, so anything
  snapshotting them will diff: `get_result`'s tool description now documents the
  `offset` domain and the codepoint realignment, reaching every deployment (its
  JSON Schema is unchanged, `minimum: 0` either way); both favicon routes now
  carry `X-Content-Type-Options` and a `Content-Security-Policy` header, with
  the bodies byte-identical; and any deployment declaring toolkits gets a
  rewritten startup warning, now split into three.

The next intentional breaking release stays reserved for issue #28.

### Added

- **Toolkit ↔ identity binding — a credential opens the view its team was
  given** (issue #37). Toolkits shipped in 0.5.0 with self-service selection:
  any authenticated caller could name any toolkit, or omit `?toolkit=` and get
  the whole registry. The binding closes that. It is declared **on the auth
  adapter**, not in a deployment-level table keyed by identity id —
  `bearerToken(secret, { subjectId: "support-team", toolkits: ["support"] })`,
  and the same two options on `clerkAuth` — because a typo in such a key means
  *unbound*, which fails open and hands over everything, while a typo in a
  toolkit *name* throws at construction. `InboundAuth.toolkitBinding` is the
  provider-wide declaration and `AuthResult.toolkitBinding` overrides it per
  identity, the documented seam for an adapter mapping its own users to views;
  the declaration is a **ceiling**, not a default — connecta intersects the two
  and grants `unscoped` only if both do, so an adapter reading a user-writable
  IdP claim cannot let a user widen their own binding. Enforcement is one point
  (`resolveToolkitScope`, after the auth gate and before any `ScopedRegistry`
  exists) deciding *whether* a scope is built; what a built scope contains stays
  entirely in `ScopedRegistry`. For a bound identity, a toolkit outside the
  binding, an undeclared or malformed name, and — without `unscoped: true` — a
  connection with no `?toolkit=` are all **403, byte-identical in status and
  body**, and the body names no toolkit: a team credential must not become a
  directory of the org's other teams. The operator log is where the three
  reasons are told apart, naming the identity, the reason and the binding, with
  the same 64-character bounding and U+2028/U+2029 escaping the toolkit
  rejection uses. A bound-but-not-`unscoped` identity is also refused the
  deployment-wide operator surfaces — `/ui/data`, `/ui/activity`, and the
  credential API — because those payloads describe every connector in the org
  and a credential write reaches every view; `/health` and the open routes are
  unchanged. **An unbound identity behaves exactly as 0.5.0 shipped**, and
  bindings are per identity, so a legacy token beside two bound ones keeps
  working. Bindings are validated in three places that each catch what the
  others cannot: the adapter throws on a declaration that does not mean what it
  says (`unscoped` with no `toolkits`, an empty `toolkits` without it, a name
  outside the grammar, a non-array); `createConnecta` cross-checks every name
  against the declared toolkits and throws on an unknown one; and **every
  request re-validates the binding it is about to enforce**, because
  `InboundAuth` is an open interface and neither half can be trusted from the
  type — a binding that fails validation is a 403 with a log line, never a
  silent drop, since dropping it would read as "unbound". `ToolkitBinding`,
  `ToolkitBindingOptions` and `BearerTokenOptions` are exported. The startup
  warning story changes with it (see Fixed).
- **Proactive credential liveness checks, so a dead credential surfaces before
  a call fails** (issue #24). A connector's auth status previously flipped only
  when something *observed* a failure — an agent's real call erroring
  `auth_required`, or an operator running `list_connectors({ probe: true })` —
  so a revoked token surfaced mid-task. Connecta now checks the credentials it
  stores and serves the verdict from the cheap surfaces. Only two credential
  shapes are eligible, each asked through the hook that exists to answer exactly
  this question: an operator-managed `credential` via `testCredentials(values)`
  / `testCredential(value)` (the same call /ui's Test button makes), and a
  downstream OAuth grant via `status(ctx)`, whose refresh *is* the liveness
  question for a token. **A check never calls a downstream tool and never
  fetches a catalog**, so it cannot mutate downstream state and no destructive
  tool is reachable from it, and **a connector with nothing stored is never
  probed** — a new optional `Connector.hasStoredCredential` answers for
  connectors holding their own credential (`remoteMcp` implements it for
  oauth) and the vault answers for the rest, so a timer never starts DCR and
  consent for a connector nobody has authorized. The core starts **no timers**,
  because it has to run unchanged on Workers: instead there are two triggers
  sharing one budget — an authenticated `/mcp` or `/ui/data` request hands a
  *due* sweep to `ctx.waitUntil` (never awaited by the request, never triggered
  by an unauthenticated or refused one), and the new
  `Connecta.checkCredentials({ baseUrl?, force?, ids? })` is an ordinary awaited
  call for the host's own scheduler — wired to a cron trigger in the Worker
  example and a `setInterval(...).unref()` in the Node and Docker ones —
  returning one `CredentialCheckResult` per connector considered, and never
  rejecting on a connector failure.
  Cost is bounded four ways: eligibility, a persisted freshness window
  (`intervalSeconds`, default 900, shared across isolates so repeated status
  reads never each produce a check), one traffic-triggered sweep per interval
  per isolate, and a per-check deadline (`timeoutMs`, default 30 000) with at
  most `concurrency` (default 4) in flight. Verdicts are persisted under
  `credhealth:<connectorId>` rather than held in memory, because on Workers the
  cron isolate is not the isolate answering status reads. `list_connectors`
  gains `credentialCheck: { state, checkedAt, message?, authorizationUrl? }`,
  present only for connectors holding a stored credential, and /ui's connector
  card renders it. What a verdict may *decide* is deliberately narrow and lives
  in one function: only `auth_required` ever sets the `probe: false` status, and
  only while nothing better has happened since — a real call that succeeded
  after `checkedAt` retires it, read deployment-wide so a sibling toolkit's
  success counts. An `error` verdict is **reported and decides nothing**: a
  check that timed out or got a 502 failed to *complete* and learned nothing
  about the credential, so letting it set the status would flip a working
  connector to `error` for a whole interval on a DNS blip. An `ok` verdict
  upgrades `unknown` to `ok` and never downgrades an observed failure, while
  `auth_required` outranks even a newer real-call failure — both say something
  is wrong, only one carries the URL that fixes it, and the failure stays
  visible as `lastError`. Recovery needs no restart and is fenced against a
  check in flight: a completed `/oauth/callback/<id>` and a credential `PUT` or
  `DELETE` drop the verdict and advance a per-connector generation counter
  (`credhealth:gen:<id>`) that a check captures at its start and re-reads before
  writing, so a check that began before consent finished cannot resurrect the
  stale `auth_required` and its stale consent URL. `credentialHealth` on
  `ConnectaConfig` tunes all of it; `CredentialHealthConfig`,
  `CredentialCheckResult`, `CredentialCheckSkip`, `CredentialCheckState` and
  `CredentialHealthRecord` are exported. Automatic re-authorization is out of
  scope — refresh rotation is already the OAuth flow's job and interactive
  re-consent stays manual through `authorize_connector`. **Known gap, filed not
  fixed:** a probe leaves a downstream MCP session open, because
  `remoteMcp().status()` connects a client that nothing closes. That has been
  true of `list_connectors({ probe: true })` and `/ui/data` since long before
  this release; the sweep makes it periodic rather than operator-triggered.
  Closing it needs a teardown seam on the `Connector` contract, so it is issue
  #66 and is named in the docs beside the feature.
- **`clerkAuth({ allowedDomains })` — "anyone @acme.com, nobody else" as one
  option** (issue #58). The policy was expressible with `gate` already, but only
  by hand-writing fetch-user / read-primary-email / compare-domain /
  handle-the-lookup-failing in every deployment, a security-relevant idiom with
  four ways to get subtly wrong. Matching is exact, case-insensitive and on the
  whole domain: `acme.com` admits `dev@ACME.com` and rejects `evil-acme.com`,
  `acme.com.evil.com`, `acme.co` and `mail.acme.com` — a subdomain must be
  spelled out — and the address is split on its **last** `@`, so
  `"dev@acme.com"@evil.com` resolves to `evil.com`. It **fails closed** on every
  uncertainty (no primary email, an unverified one, a malformed address, a Clerk
  lookup that throws), returning the same bare `403 {"error":"forbidden"}` a
  `gate` rejection returns with no hint why, while the operator gets the reason
  in the log with the domain bounded and escaped and never the local part of
  anyone's address. The list is validated at construction — a non-domain, an
  `@`, an empty list, a non-array, or a Unicode lookalike (internationalized
  domains must be written in punycode) throws where the operator wrote it rather
  than silently binding nothing. It composes with `gate`: each configured one
  must pass, the allowlist is evaluated first so a caller outside the org never
  reaches operator gate code, and one verdict per user covers both and rides the
  existing identity cache, so it costs no more Clerk calls than `gate` alone. It
  governs Clerk sign-in only — a co-configured `bearerToken` has no email to
  read. Unset, no user lookup happens at all and any authenticated user is
  admitted, exactly as before. Where this sits relative to the toolkit binding
  is now documented explicitly: `allowedDomains`/`gate` decide **who gets into
  the org**, the binding decides **what they see** once in. **Residual:** the
  identity cache is a `Map` that never evicts, and an allowlist beside open
  Clerk sign-up is the first configuration in which a stranger can populate it —
  each denied user id costs a permanent entry for the life of the isolate. The
  denial itself is correct and TTL'd; the footprint is issue #70.

### Fixed

- **MCP-mode truncation measured text blocks but truncated the envelope, and
  never fired on non-text content at all** (issue #43). The quantity that
  *decided* truncation was the text blocks' byte length; what was truncated,
  stashed and reported as `totalBytes` was `JSON.stringify(content, null, 2)`,
  the strictly larger envelope. So the head and `totalBytes` described a string
  the cap was never compared against (pinned by a test where 240 bytes of text
  sit in a 700-plus-byte envelope under a 300-byte cap — it came back inline
  before and truncates now), and an all-non-text result scored zero text bytes,
  so a single 50 KB base64 `image` block was returned inline, unbounded, with no
  `resultId` to page from. One `guardContent` now measures the same string it
  stashes and counts every block. What truncation *means* differs by content: an
  all-text envelope keeps the historical head plus notice, since a JSON prefix
  is still readable, while an envelope carrying any non-text block is replaced
  by the `{ truncated, resultId, totalBytes, hint }` notice **alone**, because
  the head of a half-written base64 image is useless and leaves unparseable
  block structure. Either way the full envelope is stashed and pages back whole
  through `get_result`, and the ~170-byte notice sits outside the cap as it
  always has on the truncated-head path. Under the cap, blocks pass through
  untouched and in order — including a result whose measurement itself is
  impossible: a `BigInt` or a cycle makes the envelope stringify throw, which is
  caught and falls back to returning the content untouched rather than failing a
  call that used to pass. **The one thing an existing `kind: "mcp"` deployment
  will notice** is stated above: results between the two measures now truncate.
- **A handler returning `undefined` emitted a `TextContent` block with no
  `text`** (issue #42). `JSON.stringify(undefined, null, 2)` *is* `undefined`,
  not a string; `guardText` then measured `enc.encode(undefined)` — the empty
  string, per the WebIDL default — took the under-cap early return, and emitted
  the non-string unchanged, so clients received `{"content":[{"type":"text"}]}`,
  which `TextContent` does not permit. The three guards that answer this same
  question each defended differently, so they now share one
  `serializeResultText`: JSON text for whatever JSON can represent, `String(
  value)` for what JSON renders as `undefined`, and `guardText` normalizes at
  the door so its size logic is unreachable with a non-string. A value JSON
  cannot serialize at all still throws and is reported as a failure. The
  semantics are now written down where `resultMode` is documented, including the
  sharp edge that only a bare `undefined` renders as `undefined` — a function
  renders as its **source text** and a Symbol as `Symbol(label)`, so a handler
  mistakenly returning a closure puts the function's source in front of the
  model.
- **`get_result`'s `offset` had none of the defense issue #32 gave `maxBytes`**
  (issue #38). An in-handler `offset: NaN` propagated through `Math.max(0,
  Math.trunc(...))`, sliced to nothing, and serialized as `"offset": null` with
  empty text and no `nextOffset` — the result vanished silently instead of
  erroring. Validity is now one shared rule spelled once for the wire schema and
  once in the handler, exactly as #32 did for the cap, and an out-of-domain
  value is an ordinary input-validation error; an offset past the end of the
  payload stays legal and answers with an empty final page. Separately, a legal
  in-range offset landing mid-codepoint emitted U+FFFD; it is now aligned
  **back** to that character's first byte — re-reading a few bytes is
  recoverable, silently skipping the rest of a character is not — and the offset
  actually served is what the response reports. Server-produced `nextOffset`
  values are already boundaries and are served exactly as given, so paging is
  byte-identical.
- **A failing catalog lookup never recorded a connector health failure** (issue
  #46). `call_tool`'s catalog-lookup catch returned a failure to the caller but,
  unlike the execution catch a hundred lines below, never called
  `recordFailure`, and neither `getTools` nor `refreshTools` compensated. A
  connector whose `listTools` fails persistently — a revoked downstream grant,
  the scenario the comment at that catch already named — therefore accumulated
  no `consecutiveFailures` and read **clean** from `list_connectors({ probe:
  false })` while every single call against it failed, which is precisely the
  cheap signal an operator or agent consults to find a broken connector. Both
  catalog-load sites now record: the shared `runCall` catch behind `call_tool`,
  `call_destructive_tool` and `batch_call`, and the `execute_code` path's
  provider build, which previously dropped a connector's whole sandbox namespace
  with nothing but a `logger.warn`. The accounting deliberately stays at the
  call sites rather than inside `Registry`: `registry` there is the connection's
  *view*, so a toolkit-scoped session records into its own health log as well as
  the deployment-wide one, and registry-level accounting would leave scoped
  sessions blind while double-counting against the probe path that already
  records. A warm-cache hit still records nothing in either direction — a hit is
  not evidence of health.
- **The toolkits startup warning fired for a configuration that cannot have the
  risk it named** (issue #45), and now tells three different stories. The check
  tested `config.toolkits` for truthiness; `{}` is truthy but resolves to no
  selectable toolkit at all, so a deployment configured that way was told that
  "any caller can choose any toolkit" — the kind of warning that teaches
  operators to skim past the ones that matter. All warnings are now keyed off
  the **resolved** toolkit map, the same one `?toolkit=` resolves against, so
  they cannot drift from what is actually selectable. With the binding feature
  the single warning splits into three, because the fix differs in each: toolkits
  with no `auth` at all (no identity exists to bind — configure `auth` first);
  toolkits with `auth` but no declared binding anywhere (the shape that
  organizes without protecting); and the dangerous middle, toolkits with *some*
  providers bound, which names the unbound ones — the shape where an operator
  believes the deployment is separated while one forgotten credential opens every
  view
  and every deployment-wide surface. Declaring `toolkits: [...], unscoped: true`
  is how an operator credential says so and stops appearing. The open-mode "no
  inbound authentication" warning remains independent of the `toolkits` value.
- **An unknown `?toolkit=` was undiagnosable from both ends** (issue #47). The
  404 is correct and its body is well worded, but mainstream MCP clients treat a
  404 on the transport endpoint as a transport failure and discard the body, and
  nothing was logged — so a one-character typo in a hand-copied MCP URL gave the
  user "failed to connect" and the operator nothing at all. A rejected selection
  now emits an operator `logger.warn` naming the rejected value and the
  configured toolkits, while the **response is byte-for-byte unchanged**: still
  no enumeration, still the same bounded echo. The new channel is bounded and
  unforgeable — the value is truncated to the same 64 characters the body echoes
  at and escaped with `JSON.stringify` plus a hand-rolled escape for U+2028 and
  U+2029, which `JSON.stringify` leaves raw — and the line is written **after**
  the auth gate, so on a deployment with `auth` configured a caller the gate
  rejects cannot make it log anything.
- **The dead `maxResultBytes` parameter on the meta-tool constructors is gone**
  (issue #44). Removed rather than exposed: `ConnectaConfig.maxResultBytes` and
  the per-connector override are already the documented answer to where a
  deployment sets the cap, a third global knob would need a precedence rule
  nobody asked for, and `ServerOptions` never carried the field, so nothing
  production could reach it — the constructors are internal factoring and are
  not part of the exported API. Cap tests now configure the deployment cap the
  way `createConnecta` does, so they also pick up its normalization, plus a new
  end-to-end test that a `createConnecta({ maxResultBytes })` value truncates
  and pages over the wire. The effective cap for a deployment that sets nothing
  is unchanged.
- **The documented `ApiOptions` and `RemoteMcpOptions` now match the source
  field for field** (issue #41). Both were presented as verbatim `export
  interface` listings while silently dropping real fields, which is worse than
  no listing: `ApiOptions` lacked `credential`, `testCredential`,
  `testCredentials` and `strictValidation` — putting the docs in direct
  contradiction with the README quick start, which uses `credential` — and
  `RemoteMcpOptions` lacked `requireHttps` and `logger`. Two of the omissions
  are security controls, so `strictValidation` and `requireHttps` now carry
  behavior, default and threat model verified against the implementation. Same
  sweep: the credential field sub-shape had dropped `description`/`placeholder`,
  the `validateToolInput` example omitted `failClosed`, and the `clerkAuth`
  bullet claimed `authorizedParties: [connectaOrigin]` is passed to
  `authenticateRequest` when the source deliberately does not — an OAuth access
  token may carry no `azp` — and pins `azp` by hand for session tokens instead.
  The remaining listings were checked against source and were accurate as
  written. **Residual, filed not fixed:** the review that produced this pass
  also found that `/ui` offers its credential Test button from the mere presence
  of a test hook, without checking it matches the credential *shape* configured,
  so a fully configured named-fields credential can answer "configure the
  credential before testing it" (issue #55).

### Security

- **Favicon bodies are served inertly, completing the URL-position invariant**
  (issue #31). `/favicon.svg` returned an operator-supplied SVG verbatim as
  `image/svg+xml` with no `X-Content-Type-Options` and no CSP, so a `<script>`
  inside a branding SVG executed **on the deployment origin** the moment anyone
  navigated straight to the URL — strictly more powerful than the
  `favicon.href` vector 0.5.0 closed, because the payload is same-origin. Both
  favicon routes now answer with `X-Content-Type-Options: nosniff` and
  `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline';
  sandbox`. Neutralizing the *response* rather than inspecting the body is what
  keeps every valid static SVG byte-identical, the built-in mark included, and
  inline styles stay allowed because the default mark uses one to follow the OS
  colour scheme while CSS cannot script. `.ico` bodies are inert bytes and are
  still served verbatim, but deliberately in scope of the same headers, so the
  rule reads "every favicon route is neutralized" rather than "whichever route
  happened to get attention".
- **`uiAuth.frontendApiUrl` is scheme-gated.** It was the last operator-config
  value reaching a URL-valued HTML position — the `<script src>` of `/ui`'s
  sign-in loader — without one. It now requires an absolute `https:` URL,
  deliberately stricter than the branding gates with no `http:` and no loopback
  carve-out, because nobody types this value: `clerkAuth` derives it from the
  publishable key and Clerk's Frontend API is always https. A rejected value
  reaches neither position on the page — the loader tag is not emitted, and the
  serialized `AUTH` object is enumerated field by field so the bad URL cannot
  slip in through the inline script. `/ui` still renders, reports that Clerk
  could not load, and `createConnecta` logs a warning naming the provider, the
  same fallback-and-warn posture the branding drops established. **Residual:**
  `uiAuth.signInUrl` and `signUpUrl` are operator config that reaches the
  browser as a *navigation target* rather than as a rendered attribute, so the
  invariant as written does not cover them and neither does any gate; the
  exposure is narrow (`/ui`'s nonce CSP blocks a `javascript:` navigation on a
  CSP3 browser, the `'unsafe-inline'` legacy fallback would not) but the
  exception is the cost. Issue #56.
- **`/oauth/callback/<id>` still distinguishes a real connector id from an
  invented one** to an unauthenticated caller — 404 for unknown, 400 for a real
  connector with a bad `state`. Nothing is authorized and `verifyState` still
  holds, but the connector inventory leaks, which softens the same "not a
  directory" property the toolkit binding above is built to provide.
  Pre-existing, found while reviewing that binding, filed as issue #62.

## 0.5.0 — 2026-07-26

A feature release. Toolkits, per-connector usage guides, and per-connector
result caps are the substance; a paging fix, a docs coherence pass, and a
cleared audit advisory round it out. Nothing here is breaking, and a deployment
that declares none of the new options keeps its 0.4.1 *runtime* behavior on
every path that matters: an unscoped connection still sees the whole registry,
a zero-guide catalog gains no discovery text, and an unset cap truncates where
it always did. One narrow exception — a request carrying `?toolkit=` against a
deployment that configures no toolkits is now a 404, where 0.4.1 never read the
parameter and served the request; no 0.4.1 client had reason to send it. Three
textual changes are unconditional and reach every deployment, so anything that
snapshots them will diff: the `get_result` tool description now documents the
accepted `maxBytes` range, its `maxBytes` JSON Schema tightens from
`exclusiveMinimum: 0` to `minimum: 1`, and the matching validation error
message is reworded. The next intentional breaking release stays reserved for
issue #28.

### Added

- **Toolkits — named scoped views over one deployment's registry.** A connecta
  deployment belongs to an org; a toolkit is the slice one team group sees.
  Operators declare them in the new `ConnectaConfig.toolkits` (`{ support: {
  connectors: [...], includeTools?, excludeTools? } }`, with per-tool address
  grain; `ToolkitConfig` and `ToolkitDefinition` are exported), and a client
  selects one with `?toolkit=<name>` on the MCP URL. The boundary is a single
  enforcement point: a `ScopedRegistry` built once per HTTP request — the
  transport is stateless, so there is no longer-lived connection to hang it on
  — with every meta-tool and the `execute_code` sandbox bridge typed against a
  narrow `RegistryView` rather than the full `Registry`, so reaching for an
  unfiltered method is a compile error instead of a silent leak. All nine
  meta-tools are scoped; an out-of-scope address fails byte-identically to a
  nonexistent one; `get_result` stashes are namespaced per toolkit so a scoped
  session cannot page out a sibling's results; and health observations are
  per-toolkit so one scope's `lastError` never names another's tools. A
  monotonic has-ever-succeeded flag is the one deployment-wide *observation* a
  scoped view can read back, so scoped sessions don't misreport live remote
  connectors as `unknown`. Plenty of other state is shared by design and is not
  scoped at all — the tool-catalog cache, and, worth saying out loud, the
  `conn:<id>:` storage namespace and the credential vault: **a downstream OAuth
  token obtained under one toolkit is usable from another.** `/ui`, `/health`,
  and the OAuth pages stay unscoped operator surfaces. **Selection is
  self-service: any caller who can reach the endpoint may name any toolkit, or
  omit the parameter and see the whole registry.** A toolkit scopes visibility,
  not identity — binding a team member to a toolkit belongs in `auth`, and
  enforcing that binding is a deliberate follow-up (issue #37). Until it lands,
  treat toolkits as an ergonomics and context-budget feature rather than access
  control; connecta warns at startup when toolkits are configured without
  inbound `auth`. `InboundAuth.authorize` already receives the full request, so
  an adapter can refuse a mismatched `?toolkit=` today.
- **Per-connector usage guides, served by the existing `skills` meta-tool.** A
  connector declaration can carry `usageGuide` — agent-facing markdown,
  config-as-code, and a new pass-through option on both `ApiOptions` and
  `RemoteMcpOptions`. `skills({})` then lists the built-in `usage` guide
  alongside one summarized entry per guided connector, with `skills({ name:
  "connector:<id>" })` returning the guide verbatim. Collision with a built-in
  skill name is structurally impossible because the built-in names are bare
  identifiers that never contain `:`, so no `connector:<id>` can ever match one
  — not even when a connector's id is literally `usage`. The prefixed form is
  also the only way to reach a guide: a bare connector id is never resolved,
  and errors with a pointer to the prefixed name rather than shadowing
  anything. Discovery is conditional: the extra `usage` section and the `guide`
  hints on `search_tools`/`describe_tools`/`skills` appear only once some
  connector declares a guide, so a zero-guide deployment's catalog is
  byte-identical to before — with one exception: the `skills({ name })` error
  wording for connector-shaped names. Those branches are gated on the name
  matching a connector id, not on any guide existing, so asking for a bare
  connector id now reports that the connector has no usage guide where 0.4.1
  said `Unknown skill`, and `connector:<unknown>` reports an unknown connector.
  Guides follow the connection's toolkit scope — a scoped session sees only
  in-scope guides.
- **Per-connector `maxResultBytes` override.** The inline-result byte cap now
  resolves per call as connector value → global `ConnectaConfig.maxResultBytes`
  → the built-in 50 000 default, so a connector that habitually returns large
  payloads can be capped without shrinking everything else. It is a new
  `maxResultBytes` field on the `Connector` interface with pass-through options
  on both `ApiOptions` and `RemoteMcpOptions`. Resolution happens after address
  resolution inside the call path, so `call_tool`, `call_destructive_tool`, and
  each leg of a `batch_call` use their own connector's cap. `get_result`'s
  default page size deliberately stays on the global cap — a stashed result
  carries no connector identity — and `execute_code` host-call results never
  flowed through this truncation path at all (they have a separate guard on the
  final sandbox return), so they're unaffected. A toolkit can neither raise nor
  lower a cap.
- **`ToolCallActivityEvent.toolkitId`** — an optional field on the exported
  activity event, set to the toolkit a call arrived through and absent on
  unscoped calls. Every custom `ActivityStore` now receives it, so a sink that
  persists into a typed or column-bound schema needs a migration to keep the
  value rather than drop it on the floor; sinks that pass the event through
  untouched need no change.

### Fixed

- **`maxResultBytes` is validated at all three intake points, and `get_result`
  paging can never fail to advance** (issue #32). The cap is now a whole number
  of bytes >= 1, enforced from one shared definition. An unusable operator
  value (zero, negative, `NaN`, non-integer, `Infinity`) emits a startup
  warning through the existing insensible-config channel — naming the connector
  for a per-connector override, and quoting the exact value the runtime falls
  back to — instead of silently misbehaving: previously `0`/`NaN` served a
  0-byte head, and a *negative* cap served a **larger** head than the default
  (`Uint8Array.slice` counts from the end) while still claiming truncation. A
  bad `get_result` `maxBytes` argument is now an ordinary input-validation
  error. On top of intake validation, `alignEndToCharBoundary` widens any
  window that would yield no bytes, so a page inside the payload always
  advances; the end of the payload is handled separately, by only reporting a
  `nextOffset` while the window stops short of the total. Between them, paging
  terminates whatever effective page size reaches it. Worth recording so the
  issue isn't closed on a false premise: the *client*-triggerable hang the
  issue suspected was confirmed never reachable — the wire schema already
  rejected non-positive `maxBytes` before dispatch, verified empirically
  against the previous release. The hang was real but operator-triggered only;
  the in-handler check is defense in depth for in-process callers. Valid values
  behave byte-identically to 0.4.1.
- **Documentation coherence pass across README, `docs/`, and `examples/`.** The
  changes above each documented themselves; nobody had reconciled the set.
  Fixed: a TOC link to an anchor that never existed, a toolkits section that
  opened by calling a toolkit "an access boundary" in direct contradiction of
  the "what toolkits are *not*" text below it, a `ConnectaConfig` table missing
  `toolkits` and `probeTimeoutMs`, design.md's silence on guides and toolkits,
  and a `serveMcp` misattribution of where the scope is actually built.
  **Operators running the worker example should note a schema migration**: its
  `ActivityStore` dropped `toolkitId`, the field that shows which team's view a
  call came through. The example now binds and reads back a `toolkit_id`
  column, and its README carries an `ALTER TABLE` note for pre-existing D1
  tables — without it, every insert fails with `no such column`, and because
  activity writes are best-effort the failure is invisible to the caller (it
  surfaces only as a warning per write in the operator log) while the activity
  table stops filling.

### Security

- **`branding.favicon.href` is now scheme-gated**, completing the branding-URL
  invariant begun in 0.4.1 (issue #29). All three branding URLs are validated
  in one resolver shared by both HTML surfaces (`/ui` and the OAuth result
  pages). A favicon href must be an absolute http(s) URL or a genuinely
  root-relative path — enforced structurally, after stripping the tab/LF/CR
  characters URL parsers ignore, with an origin comparison kept as defense in
  depth. Root-relative only, because `/ui` and `/oauth/callback/<id>` sit at
  different depths and a document-relative path would resolve differently on
  each. A rejected value falls back silently to the default `/favicon.svg` and
  is named in a startup warning — which also names a dropped `productUrl` or
  `ownerUrl`, so a deployment that has been quietly carrying one of those since
  0.4.1 will start seeing a warning line it did not see before.
  `resolveBranding` also reads every field through a string guard, so malformed
  branding from an untyped JavaScript caller degrades to defaults instead of
  throwing at construction.
- **GHSA-frvp-7c67-39w9 cleared, and `check:security` tightened from `high` to
  `moderate`.** The advisory (a Windows-only path traversal in
  `@hono/node-server`'s `serve-static`) is resolved by a root `overrides` entry
  pinning `@hono/node-server@^2.0.12`. No *declared* dependency version changes
  — the MCP SDK stays where it was — though the override does of course move
  the resolved transitive package across a major, 1.19.14 to 2.0.12. The
  planned SDK bump could not work: every SDK release from 1.25.0 onward pins a
  `@hono/node-server@^1.19.x` range that can never resolve to the patched 2.x
  line, and it is those same releases that pull the package in at all. This is
  audit-noise remediation rather than live vulnerability remediation — a
  module-graph trace from every SDK entrypoint connecta uses found no reachable
  `@hono/node-server` import, and the vulnerable `serve-static` subpath is
  imported by nothing in the tree — which is what makes the forced major safe.
  The old `high` gate caught high and critical findings correctly, but by
  construction could never surface this moderate one; `SECURITY.md` is updated
  to match, having still recorded the advisory as an accepted open finding
  under the old threshold. **Residual, stated plainly:** npm applies
  `overrides` only at the root project, so consumers who install this package
  still resolve the `1.19.x` range and will keep seeing the advisory in their
  own audits until the SDK moves to `@hono/node-server@^2`. Tracked as issue
  #40, which also retires the override.

## 0.4.1 — 2026-07-25

A security-hardening release from a full audit of the codebase. Every change is
backward-compatible: new safety that could alter behavior is opt-in or a
generous default, and existing well-behaved deployments are unaffected. No
sandbox-escape, RCE, or XSS was found; the items below are the real gaps.

### Security

- **QuickJS sandbox log memory is now bounded.** `execute_code`'s `console.log`
  capped only the *number* of retained entries (200), not their size, so
  untrusted guest code — the sandbox's explicit threat model — could
  `console.log("x".repeat(25_000_000))` two hundred times and retain multiple
  GB of host memory, OOMing the Node process. Each entry is now truncated to 8k
  chars and the cumulative buffer to 256k, both at capture time. Small logs are
  byte-for-byte unchanged.

- **The `fileStorage` state file is now owner-only.** It holds downstream OAuth
  access/refresh tokens in cleartext on the Node backend and was written with
  no mode (world-readable `0644`), so any local user could read long-lived
  tokens. The directory is now `0700`, the temp file `0600` (the atomic rename
  preserves it), and an existing loose-mode file is repaired to `0600` on load.
  Repair is best-effort so a non-POSIX filesystem can't block startup.

- **Cleartext-credential and destination guard on `remoteMcp`.** Static
  `headers` credentials were attached with no scheme check, so an `http://`
  `url` sent bearer tokens / API keys in cleartext. `remoteMcp` now warns at
  construction when headers-auth targets a non-https, non-loopback URL, and a
  new opt-in `requireHttps` makes that a hard error. A `NOTE` documents the
  residual redirect-following SSRF in the SDK's fetch transport (a malicious
  downstream could 3xx-redirect to an internal address); a full guard needs
  manual redirect handling in the SDK and is deferred to a non-patch release.

- **Construction-time warnings for insecure deployment shapes.**
  `createConnecta` now emits a one-time `logger.warn` when: no inbound `auth`
  is configured while credential/OAuth connectors are present (any caller
  reaches the credential vault — connecta's trust model is single-domain, so an
  open or open-signup deployment grants every caller full access); `publicUrl`
  is unset while OAuth connectors exist (the downstream `redirect_uri` is
  derived from the attacker-influenced inbound `Host` header — set `publicUrl`
  to a fixed https origin); or a connector exposes `finishAuth` but not
  `verifyState` (its `/oauth/callback` would exchange any delivered `code`).
  The shipped `remoteMcp` implements `verifyState`, so the last fires only for
  hand-rolled connectors. Full per-actor authorization remains an architectural
  change for a future release.

- **The discovery meta-tools no longer hang on a stuck downstream.**
  `list_connectors`, `search_tools`, and `describe_tools` fanned out live
  probes to every connector with no deadline, so one hung downstream stalled
  the whole call. Bounded by the new `probeTimeoutMs` (below); a timed-out
  connector degrades to an unavailable/errored entry. The bound is
  caller-facing — the registry takes no `AbortSignal` yet, so the underlying
  fetch is not cancelled; real cancellation is a documented follow-up.

- **`/ui` now ships a nonce-based script CSP.** The operator page carried no
  script-restricting CSP, so any future escaping regression would be directly
  exploitable. It now sends a per-request `script-src 'nonce-…' 'strict-dynamic'
  https: 'unsafe-inline'; object-src 'none'; base-uri 'none'; frame-ancestors
  'none'`. `'strict-dynamic'` keeps Clerk's runtime-injected scripts working;
  the `https:`/`'unsafe-inline'` fallbacks are ignored by modern browsers and
  only cover legacy ones; and no `default-src` is set so Clerk's network/fonts
  and the inline styles stay unrestricted. Operator `branding` `productUrl`/
  `ownerUrl` values are now scheme-gated (a `javascript:` URL is dropped rather
  than rendered as a link), and credential metadata omits `lastFour` for values
  shorter than 12 chars so a short secret doesn't leak half of itself.

### Added

- `RemoteMcpOptions.requireHttps` (default `false`) — reject a non-`https://`
  (non-loopback) `url` at construction, and `RemoteMcpOptions.logger` for the
  cleartext-credential warning.
- `ApiOptions.strictValidation` (default `false`) and
  `ValidateToolInputOptions.failClosed` (default `false`) — reject a call whose
  `inputSchema` the validator cannot evaluate instead of passing the raw
  arguments through. The default remains fail-open (a broken schema does not
  break an otherwise working tool); `api()` also now eagerly compiles each tool
  schema at construction so a bad one warns once at startup rather than
  silently on first use.
- `ConnectaConfig.probeTimeoutMs` (default `30_000`) — per-connector deadline
  for the `list_connectors`/`search_tools`/`describe_tools` fan-out. Generous
  by default so it trips only on a pathological hang; does not apply to
  `call_tool`/`batch_call`, which carry `defaultToolTimeoutMs`.

## 0.4.0 — 2026-07-25

### Added

- `ConnectorCallError` accepts `retryAfterMs` — the wait window a connector
  already knows (a `Retry-After` header, say) and until now had no way to
  report. It round-trips into the value-mode error envelope as
  `error.retryAfterMs` (and `errorDetails.retryAfterMs` in `batch_call`), so an
  agent that receives the failure can schedule a re-issue instead of guessing,
  and the engine's retry loop waits that long in place of its exponential
  guess. A reported window is honoured exactly or not at all: up to 10 s the
  engine waits it in full; beyond that it declines the retry and returns the
  failure immediately rather than retrying inside a rate-limit window it was
  told about. The reported value is never capped.
- `ConnectaConfig.defaultToolTimeoutMs` — a deadline for `call_tool`/
  `batch_call` calls that pass no `timeoutMs`, giving the connector both a
  budget (`ctx.timeoutMs`) and a cancellation signal (`ctx.signal`) on the
  common path, as `execute_code` host calls have always had. **Opt-in and unset
  by default**: switching it on globally would put a deadline on every call in
  every existing deployment, and the failure mode is a working long-running
  call starting to time out. An explicit per-call `timeoutMs` always wins.
- `validateToolInput(schema, args, { address, logger? })` — the argument
  validation `api()` performs, extracted to `src/validate.ts` and exported so
  connectors that implement the `Connector` interface directly can use it too.
  Previously enforcement lived inside `api()`, so a hand-rolled connector whose
  manifest declared `additionalProperties: false` had nothing enforcing it: an
  unknown argument key was silently dropped, an empty body went upstream, and a
  200 was reported back as a successful write. It **returns** the non-retryable
  `invalid_args` `ConnectorCallError` (or `null`) instead of throwing, so the
  connector owns the decision — its own error prose, or stripping a
  connector-wide convention argument the tool schema doesn't declare. `api()`
  now calls it; behaviour is unchanged (`test/api-connector.test.ts` is
  untouched).
- `@zackbart/connecta/json-schema` — re-exports `Validator` from
  `@cfworker/json-schema`. It was already a direct dependency but not public,
  so downstream build-time validation (a manifest generator asserting its own
  output) resolved it only through npm hoisting.

### Fixed

- `compactSchema` — the rendering behind `search_tools` and `describe_tools`,
  and for most models the only description of a tool they ever read — dropped
  `const` and did not handle `allOf`. A discriminated union, the standard shape
  for "one of these request bodies", therefore rendered as several textually
  identical branches with the field that selects them erased
  (`{ type: string, emoji: string } | { type: string, external: {…} }`), and a
  schema using `allOf` fell through to raw `JSON.stringify` — on a real
  connector that measured *longer* than the schema it was meant to compact.
  `const` now renders as a literal, so unions are self-documenting again, and
  `allOf` composes with the schema's own shape joined by `&` rather than
  replacing it: a sibling `properties`, `$ref`, `enum`, `const`, or `items` is
  no longer silently dropped, and an empty `allOf` beside real properties no
  longer erases the whole schema.
- An aborted call — including one the engine itself cancelled at its deadline —
  was classified `connector_call_failed`/`retryable: false`. An aborted `fetch`
  rejects with a `DOMException` named `AbortError` whose message matches
  neither classification regex. `classifyCallError` now checks the name before
  the message text and classifies it as a retryable `timeout`, so connectors
  that pass `ctx.signal` through no longer have to special-case it.

## 0.3.0 — 2026-07-24

### Added

- `ConnectorCallError` — a typed failure contract for `Connector.callTool`.
  Connectors can classify failures exactly (`timeout`, `auth_required`,
  `rate_limited`, `unavailable`, `invalid_args`, `connector_call_failed`) and
  set `retryable` explicitly, instead of the meta-tools regexing message text.
  Plain `Error`s keep the old heuristic as a fallback, so existing connectors
  are unaffected. `remoteMcp()` now converts the SDK's `UnauthorizedError`
  into a per-call `auth_required` error that names `authorize_connector`, so
  a token that expires between `status()` and `callTool` routes the agent to
  re-auth instead of a generic failure.
- `api()` validates call arguments against each tool's `inputSchema` (draft
  2020-12, using the existing `@cfworker/json-schema` dependency) before the
  handler runs. Mismatches fail closed as non-retryable `invalid_args` errors
  naming the offending locations. Opt out per connector with
  `validateArgs: false`. Remote MCP connectors deliberately stay
  pass-through — the downstream server is authoritative for its own schemas.
- `fileStorage(path, { logger })` — the corrupt-state-file recovery report now
  goes through the package's `Logger` seam instead of being hardwired to
  `console.error`.
- Workers runtime test suite: the vitest config now runs the suite under both
  Node and `workerd` (`@cloudflare/vitest-pool-workers`), so Workers-only
  regressions fail CI instead of surfacing in production. Two real
  `return await` bugs in the credential and sandbox paths were found and
  fixed by the new pool.
- The Docker example is now verified: CI builds `examples/docker/Dockerfile`
  and smoke-tests `/health` on every push.

### Fixed

- A connector error whose legitimate message text merely mentioned "timeout"
  was misclassified as a retryable timeout and re-run (and recorded as
  outcome "timeout" in activity). Typed errors are now authoritative for
  classification wherever they pass through `call_tool`, `batch_call`, and
  `execute_code` host calls.

## 0.2.1 — 2026-07-24

### Added

- `serverInfo` now passes `title`, `websiteUrl`, and `icons` (MCP icons spec)
  through to the initialize response, so icon-aware clients (claude.ai)
  render the declared mark and human-readable name instead of a scraped
  domain favicon.

## 0.2.0 — 2026-07-24

### Breaking

- Trimmed internal factoring out of the root export: `CredentialVault`,
  `createMetaTools`, `buildSandboxProviders`, `createExecuteTool`, and
  `sanitizeIdentifier` are no longer exported, and `Registry` is now a
  type-only export (it is still reachable as `Connecta.registry`). Import from
  source paths if you were depending on any of them.

### Added

- `Connector.handleRequest(request, ctx)` — an optional seam for
  connector-owned public routes, e.g. a signed download link minted by one of
  the connector's tools. Dispatched only after every built-in route misses, so
  a connector can add a route but never shadow `/mcp`, `/ui`, `/health`, or the
  credential API, and inside the security-header wrapper that previously only
  covered connecta's own routes. Generalizes the `/oauth/callback/<id>`
  special case.
- Branding is now complete: `productUrl`, `pageTitle`, `themeColor`, and
  `favicon: { svg, ico, href }` join the existing labels, and the dashboard's
  remaining hardcoded "Connecta" strings now follow `productName`. A
  deployment can replace every operator-facing label and mark.
- `listen()` accepts an options object — `{ port, host, maxBodyBytes,
  gracefulShutdown, shutdownTimeoutMs }` — alongside the existing plain port.
  Graceful shutdown is on by default: SIGTERM/SIGINT stop accepting
  connections, let in-flight requests finish, drain deferred work, then exit.
- `CONNECTA_VERSION` is exported and is now the single source of the version
  reported by `/health` and by the downstream MCP client handshake. A test
  asserts it matches package.json.

### Fixed

- `fileStorage` no longer silently discards a corrupt state file. It moves the
  damaged bytes to `<path>.corrupt-<timestamp>`, logs loudly, and starts from
  empty — previously the next write persisted `{}` over irreplaceable
  downstream OAuth tokens and credential-vault entries. If the file cannot be
  moved aside, startup fails rather than overwriting it.
- The Node adapter streams response bodies instead of buffering them through
  `arrayBuffer()`, and caps request bodies at 10 MiB (413) instead of
  accumulating them without limit.
- Deferred work now settles on Node: `listen()` supplies a `waitUntil`
  equivalent and drains it on shutdown. The Workers example passes `ctx`
  through, so the `defer` path is exercised on both runtimes.
- The meta-tools carry their own MCP behavior annotations. Previously only
  `skills` and `call_destructive_tool` did, so hosts that gate on hints treated
  read-only meta-tools as potentially destructive — and a connecta aggregated
  behind another connecta would have been refused by its own fail-closed
  policy.
- `listen()`'s request handler logs the error it catches instead of returning a
  bare 500.
- The import-graph purity test now also rejects dynamic `import("node:…")`,
  which previously slipped past both of its patterns.
- Operator-supplied `branding.productName` is escaped for the `<script>`
  context it is inlined into, not just for HTML attributes.
- A mid-stream response failure destroys the connection instead of appending an
  error string to the partial body the client is already reading, and graceful
  shutdown closes idle keep-alive sockets rather than waiting out its own
  deadline on them.

## 0.1.1 — 2026-07-24

- Fix: `/health` is no longer 308-redirected to `publicUrl` when it is reached
  over plain HTTP. Container and orchestrator liveness probes hit loopback
  without `X-Forwarded-Proto`, so the redirect made an internal health check
  depend on external DNS, TLS, and any proxy in front of connecta — the shipped
  Docker `HEALTHCHECK` reported unhealthy for every HTTPS `PUBLIC_URL`
  deployment. All other routes still redirect.

## 0.1.0 — 2026-07-23

- Initial public package release.
- Generic API and remote MCP connector contracts.
- Nine fixed meta-tools with progressive tool discovery and approval boundaries.
- Optional sandboxed code mode for dependent read-only orchestration.
- Generic storage, activity, authentication, and credential-management seams.
- Node and Web-standard fetch runtimes.
- Optional Clerk authentication adapter.
