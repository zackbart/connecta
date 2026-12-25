---
type: fixed
---

A refreshed OAuth token keeps its expiry when the server sends `expires_in` as text, such as `"3600"`, so the next call renews it before it lapses. A negative, empty, malformed or implausibly large lifetime counts as no expiry.
