---
type: fixed
---

QuickJS programs keep text after an embedded NUL character in string returns and console logs instead of silently cutting it off. An oversized host result from `connecta.call({ address })` now names the called address instead of `[object Object]`, and names `connecta.call` when no address can be read.
