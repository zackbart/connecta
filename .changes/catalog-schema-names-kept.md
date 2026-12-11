---
type: fixed
---

A listed tool's `inputSchema` and `outputSchema` keep every name exactly as the downstream listed it, or the complete catalog is refused with a non-retryable `connector_call_failed` error, as a tool name already is: every object key outside `examples` and `default` values, and every `required`, `dependentRequired` and `dependencies` entry, `$ref`, `$dynamicRef`, `$id`, `$anchor`, `$dynamicAnchor`, `enum`, `const` and `x-mcp-header` value, at every depth, so `required` names only properties the schema serves and no two properties share a key. Other text, such as `description`, `title`, `examples` and `default`, is still redacted in place and the tool still served. This holds on the first listing, on a relist, for a stored catalog read back, for a peeked catalog and for `api()` connector listings.
