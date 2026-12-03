---
type: added
---

`googleAccount()` takes `people: { sensitiveFields: "drop" | "return" }` and passes it to the People connector only, in OAuth and delegation modes (#1549). A deployment that returns People's sensitive fields no longer needs a separate `people()` connector with its own callback, consent and grant. The default stays `"drop"`, no tool argument changes it, and construction refuses an invalid value or `people` options when `products` excludes `people`. To move a separate People grant onto the account, disconnect it, change the configuration, choose Reconnect on the account for the added scopes, then remove the old callback URI; `documentation/providers.md` has the steps under "Move a separate People grant onto the account".
