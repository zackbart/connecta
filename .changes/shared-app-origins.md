---
type: added
---

`sharedAppOrigins`, on `clerkAuth` and on a custom `InboundAuth`, names the `appOrigins` where a maintainer may also manage shared connections, for an app only your own staff use. `GET /ui/api/connections` now also returns `shared`, the shared connections the person may manage, and a credential's `manage` says when it is `testable` before saving. An app listed only in `appOrigins` still reaches personal connections alone. `appRequestOrigin` is exported for custom providers that accept another app's token. See [connections in your own app](documentation/app-connections.md#let-maintainers-manage-shared-connections-there).
