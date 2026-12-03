---
status: proposed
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
metadata. Discovery groups by `product`, search shows the
account a query names, and a folded row marks the account as unspecified when the
query names none or several. No authorization, pool, classification,
grant or routing check reads it, and grouping happens after the caller's view is
applied, so a pool that sees one of two accounts sees an ordinary connector.

The inventory prints each account's real connector id. A pattern such as
`<account>_gmail` would be shorter, but an agent would have to assemble an
address, and ids are the deployment's to choose. Titles and purposes of grouped
accounts are dropped, because the product heading says what they share. Product
headings give way before any id does.

Naming is exact: a whole label, a connector id, an exact tool address or, on reads,
a whole declared address. Scoring shared words was tried first, and it let a
recipient's domain, a tool's own words or part of a label choose the account for a
write. A query that names an account loosely keeps the mark, which costs a question;
a wrong guess costs a message from the wrong account. For the same reason the query
is judged against every visible account of the product, not only the folded row.

A connector's declared `product` counts as one of its names, as its title does.
Otherwise `gmail send` could rank a connector whose id is `gmail` above its
siblings, drop them before folding, and show one account without the mark.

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

The tool-less connector `googleAccount()` returns holds the grant and nothing to
call. Beside a visible product connector that declares `account` it takes no
inventory entry, and endpoint facts mark it `unlisted`, which existing clients
already honor, unless the pool unlists every such product connector. `authorize_connector` accepts it as before.

## Consequences

A deployment that declares no `account` serves the same descriptions, search
pages and endpoint facts; only the built-in `usage` guide gains one line. Adding
`account` changes the program tools' descriptions, so a host that remembers
approval by description text may ask again.

Reconsider if agents still write from the wrong account when
`accountUnspecified` is present. That would be evidence for refusing the call
rather than describing the choice.
