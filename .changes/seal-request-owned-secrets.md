---
type: fixed
---

Sealing a program's stashed results now also waits for its connectors' `closeScope`, including that of requests nested in the run such as downstream skills operations, for at most 2.5 s after each began; a teardown still running then leaves every result unpublished. Failed runs still retain completed reads while teardown runs. If the request's secret set grows while results are being published, every result of the run is refused, and headers already written get their refusal markers even when the caller cancels. A `remoteMcp()` request issued after its transport closed is now refused before its credentials join the secret set or it is sent.
