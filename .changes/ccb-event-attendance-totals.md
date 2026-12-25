---
type: fixed
---

`ccb()`'s `get_event` with `withAttendance` returns the occurrence's status, total attendance and visitors, read from CCB's attendance summary. It now needs `occurrence`, and is refused before any request without it.
