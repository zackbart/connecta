---
type: changed
---

Storing a long result for paging takes one storage round trip less. Its final ledger update starts from the ledger its booking wrote and reads it again only when another result was booked in between.
