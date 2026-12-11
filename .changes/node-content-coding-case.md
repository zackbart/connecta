---
type: fixed
---

The Node guarded transport reads `Content-Encoding` coding names without regard to case, as RFC 9110 section 8.4 requires, so `GZIP`, `X-Gzip`, `Deflate`, `Br` and `Identity` decode as their lowercase forms do, alone or in a list; a coding it does not support is refused in any case, alone or in a list.
