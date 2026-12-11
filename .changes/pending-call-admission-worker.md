---
type: changed
---

Connector call admission and the Worker Loader executor now hold the rules their code comments stated in tests: a queued call keeps neither its arguments reachable nor reads its signal from the releasing request, an aborted or interrupted waiter gives back any permit granted before it heard, close refuses every queued caller at once, partition keys are bounded at 128 UTF-8 bytes on both sides, a released Worker lease never runs a host function dispatched after it and leaves its host functions collectable, and the Worker executor's defaults (a 50 s guest deadline, two runs, eight queued for up to 40 s, a 1 s retry hint) are pinned. Both source files lose their remaining comments; behavior is unchanged.
