---
type: changed
---

Reads kept after a host-call budget stop now use at most a quarter of the result stash, 16 reads by default, so reads kept after other program failures still have room. When several `read-repeatable` calls fail, the result now leads with the answer that ended the run if it is among the first ten failures (identical answers are not told apart). Advice about calls that did not end the run points to `failedCalls`.
