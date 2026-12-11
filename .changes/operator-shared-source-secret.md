---
type: changed
breaking: true
---

`OperatorSharedSource` from `@zackbart/connecta/ui` gains `"secret"`, the source of a shared credential with at least one field bound to a secret source. An exhaustive `switch` or a `Record<OperatorSharedSource, …>` over it stops compiling until it handles `"secret"`.
