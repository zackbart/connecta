---
type: changed
breaking: true
---

`buildUiData` from `@zackbart/connecta/ui` requires its registry argument to have `credentialReadyFor(id, requestScope?)`, which resolves to whether the stored credential holds every declared field without asking a secret source or the downstream. Pass `connecta.registry` or a view it returns; a hand-written registry view must add the method.
