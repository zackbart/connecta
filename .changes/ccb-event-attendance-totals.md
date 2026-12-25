---
type: fixed
---

`ccb()`'s `get_event` with `withAttendance` returns the occurrence's status, total attendance and visitors, read from CCB's attendance summary. That second request counts against the connector's call budget and needs the `read:event_attendance` scope, which the default scopes include. `withAttendance` now needs `occurrence`, and is refused before any event request without it.
