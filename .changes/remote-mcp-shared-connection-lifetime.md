---
type: fixed
---

A `remoteMcp()` connection attempt that several calls in one request scope wait on lasts until every one of them has been cancelled or the request scope closes. One call's timeout or cancellation ends only that call's wait: the token renewal the downstream's handshake asks for still runs for the calls that remain, and their outcomes are classified from what the downstream and the authorization server answered, so another call's timeout never marks the connector as needing authorization or fences its catalog. Once every waiting call has been cancelled, or the scope closes, the attempt and any renewal it started end before another token request is sent.
