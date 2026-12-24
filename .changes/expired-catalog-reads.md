---
type: changed
---

Expired and refreshed tool catalogs take fewer storage round trips. An expired catalog's generation, credential and refusal are checked once, in one statement, and publishing a listing reads the stored manifest beside its last check. A warm search over three expired catalogs takes 49 D1 round trips instead of 64, its background refreshes included.
