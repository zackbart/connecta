---
type: fixed
---

A search whose whole query is one exact tool address now shows that address when several connectors offer the identical tool. Previously another connector's row could be shown, with the requested address in `alsoOn`, when the query's words matched the other connector's id or title better: `mail.send_message` could show `send_mail.send_message`. This applies whether or not connectors declare an `account`.
