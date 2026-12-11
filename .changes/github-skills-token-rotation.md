---
type: fixed
---

A GitHub skill snapshot stored under `tokenIdentity` is checked again against the source's current token before it is served or renewed, in every process, including one that only reads the stored snapshot. The snapshot record keeps a keyed digest of each token it was checked against, never the token, so a token it already passed is not checked again; a record without one is checked on its next read. A stored file or manifest that holds the current token is deleted and not served, and a sync no longer reuses a stored file that holds it.
