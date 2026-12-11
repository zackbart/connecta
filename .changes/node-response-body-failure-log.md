---
type: fixed
---

The Node adapter logs a response whose body stream fails as one `[connecta] request failed` line at `error`, with the same failure record as a handler that throws (its error class, never its message), whether the stream fails before its first chunk or after some were sent, and then closes the connection; the client receives nothing beyond the bytes already sent. A client that disconnects while the body streams is not logged as a failure, and a handler that throws is still logged once.
