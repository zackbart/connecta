# CCB review

The pinned source URL needs its `?download=1` query; without it the host answers 403.

- CCB labels many JSON request and response bodies `*/*`. Modeled bodies with that label are admitted as JSON.
- Empty `properties` objects in the pin, including every search domain's filters, accept vendor-defined keys.
- An empty `X-Next-Page` header ends paging; otherwise `X-Total-Pages` decides. `X-Total` is the exact count.
- CCB answers a permission gap with 403, so 404 proves absence. It documents no 409 conflict.
- CCB does not accept NDJSON.
- A refresh returns a new token pair and revokes both old tokens; a spent refresh token answers 401 `invalid_grant`, CCB's status for every token error. The code exchange and the refresh both need the v2 `Accept` header.
