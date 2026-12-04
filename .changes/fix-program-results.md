---
type: fixed
---

A program whose write has an unknown outcome keeps its `emittedDiscarded` count, `diagnostics`, and `logs` (when they fit the result cap) in the `write_outcome_unknown` envelope instead of dropping them.
