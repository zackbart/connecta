---
type: fixed
---

A search that names one account of a product (by connector id, label or address) whose catalog did not answer now says so: that account's `catalogErrors` entry comes first, and every row of the product carries `accountUnspecified: true` and `namedAccountUnavailable: { connector, code, retryAfterMs? }`, so another account's tool is no longer presented as the named account's match. Those rows are not grouped with another product's identical tool, and no ready call is offered on the product's other accounts.
