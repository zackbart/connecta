---
type: fixed
---

Once an agent token operation's window has ended, `rotate`, `revoke` and `adopt` start no further storage call and report no success, even if the wall clock steps backward while a storage call is stalled; this holds for the removal of an operation's own uncommitted record and lookup as for every other step. A `deadline` option that is not a usable time (not a number, or `NaN`) is refused with a `TypeError` before any storage call, so the operation writes nothing and the current token keeps admitting. `Infinity` leaves only the two-second bound, and a deadline that has already passed is refused as before with `outcome_unknown`.
