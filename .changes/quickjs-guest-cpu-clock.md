---
type: fixed
---

`quickJsExecutor()` now charges a program its own CPU time instead of elapsed time (on Node 22.19 or later), and each child compiles the engine before it takes a program. On a busy machine, programs well inside the 250 ms guest CPU budget no longer fail with "Execution exceeded the 250ms guest CPU budget." The budget is unchanged.
