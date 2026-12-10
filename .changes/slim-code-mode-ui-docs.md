---
type: changed
---

`documentation/code-mode.md` and `documentation/operator-ui.md` now state only what the published `GuestApi` and operator contract declarations cannot, cutting the shipped docs from 199 KB to 105 KB. The operator contract JSDoc gains the facts the doc used to carry, and now says correctly that a shared OAuth grant's `savedAt` is always `null`.
