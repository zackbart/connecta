---
type: fixed
---

Unscoped search no longer drops connectors whose catalogs it already holds. An expired but complete catalog is listed at once, marked stale with code `not_asked`, and refreshed once the request has closed (at most four per request and no more than `discovery.concurrency`, least recently tried first, under the connector's discovery-health lease), instead of being probed in the foreground and re-read under a one-second deadline that large catalogs missed. A connector the discovery budget left unasked is reported as `not_asked` rather than as a timeout. Stored catalog reads reuse the redaction walks an earlier pass over the same objects proved, cutting search CPU without serving any catalog with less redaction.
