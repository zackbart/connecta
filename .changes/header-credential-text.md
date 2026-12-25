---
type: fixed
---

Echoes of credentials sent in headers are now redacted in more cases: credentials holding non-ASCII text, and Basic credentials sent in less common header forms. The `short_secret_not_redacted` warning reads the same headers and counts characters instead of bytes.
