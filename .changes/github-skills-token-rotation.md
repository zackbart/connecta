---
type: fixed
---

A GitHub skill snapshot stored under `tokenIdentity` is served, listed or renewed only after it is checked against the token the process resolved, and a process that has not resolved a token calls the function first and, when the function fails, serves only a snapshot a token has passed. The snapshot record keeps keyed digests of up to eight tokens it passed, never a token. A record without them is checked on its next read, and until then a process whose token function fails does not serve it. A process deletes, and does not serve, a stored file or manifest that holds the token it resolved, and its syncs reuse no stored file that holds that token.
