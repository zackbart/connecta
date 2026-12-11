---
type: fixed
---

`listen()` sends every `Set-Cookie` header a `Response` carries as its own header line, in the order the `Response` holds them, including cookie values that contain a comma such as an `Expires` date; every other header is written as before, with repeated values joined into one line.
