---
type: fixed
---

A refreshed OAuth token keeps its expiry when the server sends `expires_in` as text. Sign-in and refresh now read the same lifetimes: a non-negative number, or text holding only digits with an optional decimal part, such as `"3600"` or `"120.5"`, cut down to whole seconds. Any other value the token response is accepted with, such as a negative number, `null`, empty text or `"1e3"`, counts as no expiry, as does a lifetime too large to be a safe integer in milliseconds.
