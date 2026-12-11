---
type: fixed
---

Sealing a program's stashed results now waits for its connectors' `closeScope` to settle, as it already waited for credential reads, because closing a connector can still send and register a credential after the program returns. If the request's secret set grows anyway while results are being published, every result of the run is refused rather than kept, so no result a later request can page holds a secret the run sent.
