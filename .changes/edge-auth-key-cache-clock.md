---
type: fixed
---

`@zackbart/edge-auth` 0.2.2: every period of the shared JWKS key cache (the ten-minute key lifetime, the hour that fetched keys keep verifying while fetches fail, the 30 s hold-off after a failed fetch, the 30 s hold-off between refetches for an unknown `kid`, and the time a refetch counts as running) ends after its length on `performance.now()`, or sooner once the verifier's `now` clock passes its end. Token claims (`exp`, `iat`, `nbf`) are still checked against `now`. The API is unchanged, and Connecta pins edge-auth 0.2.2.
