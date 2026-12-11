---
type: fixed
---

A request at `/mcp` or `/agent/<pool>` that outlives `admission.requests.maxDurationMs` before its response is returned is answered HTTP 504 with `Cache-Control: no-store` and JSON-RPC error `-33003`, whatever it was doing when the lifetime ended, including authentication that observes the request signal, an agent token lookup and a tool call. In-flight downstream work is still cancelled at the deadline, an answer produced after it has its body cancelled, a response returned before the deadline keeps its status and has its body cut at the deadline, and a caller that disconnects first still ends the request with its own reason.
