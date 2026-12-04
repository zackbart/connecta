---
status: accepted
date: 2026-12-03
issues: [1545]
supersedes: []
---

# Accounts as connector metadata

A deployment that connects one product for several accounts lists each account
as a separate connector. The program tools' inventory spends most of its 1,024
bytes repeating the product, search folds their identical tools into one row
whose address is one account, and nothing tells an agent that it still has to
choose the account.

## Decision

A connector may declare `account: { product, label, address? }`. It is display
metadata. Discovery groups by `product`. A grouped search row prefers the named account’s matching address when it is in the group, with a whole-query exact address taking precedence. Search marks a row whose account is still to be chosen. No authorization, pool, classification,
grant or routing check reads it, and grouping happens after the caller's view is
applied, so a pool that sees one of two accounts sees an ordinary connector.

The inventory prints each account's real connector id. A pattern such as
`<account>_gmail` would be shorter, but an agent would have to assemble an
address, and ids are the deployment's to choose. Titles and purposes of grouped
accounts are dropped, because the product heading says what they share. Product
headings give way before any id does.

A row carries `accountUnspecified` when another visible account of the product offers
the identical tool. That is computed from the caller's catalogs, so a sibling ranking
drops still counts. On a write row, query text never clears it: free text mixes
sender, recipient and content, and both word scoring and exact naming let a recipient,
a count or a topic choose the account for a write. Only a `connector` scope or a query
that is one exact address does. The cost is a mark on writes whose account the user
did name, so the usage guide tells the agent to use that one. A read row also accepts
a whole label, a whole address or an exact connector id, where a wrong match costs a
repeated read. Text still picks the address a grouped row shows.

In 0.62.0, [#1559](https://github.com/zackbart/connecta/pull/1559) made a named account's non-stale catalog error take priority. Search marks sibling rows with `accountUnspecified` and `namedAccountUnavailable` and withholds ready calls on those siblings. A named account listed from its last complete catalog still participates in selection. See [Lexical discovery](../documentation/meta-tools.md#lexical-discovery).

A declared `product` stands in for a missing `title` in lexical scoring. Connectors with a title keep that title for scoring. Account matching can still change the representative address of a grouped row.

`googleAccount()` sets `address` only from a fixed delegation `subject`, which every
call uses. In OAuth mode `accounts` is a consent rule: a grant bound before the rule
changed keeps its account, so an address taken from the rule could name one person
while calls reach another. Reading grants during discovery would make descriptions
depend on live state. An `address` a deployment writes itself is its own statement.

The alternatives were an `account` argument on calls, a default account, and one
connector holding several accounts. An argument or a default makes the target
of a write depend on something other than its address. One connector would merge
grants, pools and classification that are separate today. Inferring accounts
from ids or titles needs no configuration, but guesses wrong in silence.

Labels are unique within a product whatever their case or Unicode form, because a person naming
"work" should match one account. Products are compared exactly, so two different
products are never merged by accident.

In OAuth mode, `googleAccount()` also returns the tool-less grant owner. It holds the grant and nothing to call. Beside a visible product connector that declares `account` it takes no
inventory entry, and endpoint facts mark it `unlisted`, which existing clients
already honor, unless the pool unlists every such product connector. `authorize_connector` accepts it as before.

## Consequences

Implemented in [#1546](https://github.com/zackbart/connecta/pull/1546) and [#1547](https://github.com/zackbart/connecta/pull/1547).

The account-specific descriptions, grouping and result attribution require account metadata. The built-in usage guide gained one line for all deployments. [#1547](https://github.com/zackbart/connecta/pull/1547) added [shared account guides](../documentation/meta-tools.md#shared-account-guides) and names the account on call results. It also changed the narrow stashed missing-file case documented in the [0.60.0 release notes](../CHANGELOG.md#0600--2026-12-03). Adding
`account` changes the program tools' descriptions, so a host that remembers
approval by description text may ask again.

Reconsider if agents still write from the wrong account when
`accountUnspecified` is present. That would be evidence for refusing the call
rather than describing the choice.
