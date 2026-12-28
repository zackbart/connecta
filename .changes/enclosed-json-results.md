---
type: changed
breaking: true
---

`connecta.call` returns JSON that an MCP server enclosed in text as parsed `data` with `format: "json"`, and keeps the text around it in a new `surroundingText` field (#1744). It applies when one object or array starts on its own line, ends the content, and comes after a notice whose first line contains the word `untrusted`, inside a tag that wraps it, or both. Such results used to be `format: "text"` with the whole text in `data`. A program that always reads `data` as a string for these tools must check `format` or `typeof data` first; one that already does needs no change. Paged handles, stored pages and `{ all: true }` carry `surroundingText` too, and discovery now learns these tools' output shapes. Text that does not fit the rule, `structuredContent`, and direct calls are unchanged.
