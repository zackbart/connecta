---
type: fixed
---

An agent token operation's window now ends two seconds of elapsed time after `rotate`, `revoke` or `adopt` starts, or at the request's `deadline` if sooner, whatever the wall clock does: a wall clock that steps backward never extends it, and one that passes the end ends it early. Once the window has ended, or its timer has fired, the operation starts no further storage call and reports no success. A `deadline` option that is not a number, or is `NaN`, is refused with a `TypeError` before any storage call, so the operation writes nothing; `Infinity` leaves only the two-second bound, and a deadline that has already passed is refused as before with `outcome_unknown`.
