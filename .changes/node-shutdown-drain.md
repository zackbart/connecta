---
type: fixed
---

On SIGTERM or SIGINT, `listen()` closes request admission at once, so a request still queued for it is answered `503` with `server_shutting_down`, while requests already admitted finish with their real results: their `execute_code` programs keep running on the executor, and their downstream calls, including ones made after the signal, are still admitted. Only once every admitted response and all deferred work have finished does it close code and downstream call admission, reap sandbox children and exit 0. A second signal changes nothing, and when `shutdownTimeoutMs` passes first the process exits 1 as before. Calling `close()` directly still closes everything at once.
