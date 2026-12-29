---
type: added
---

`GET /ui/api/connections` now also returns `delegated`: the Google Workspace connectors that act as the signed-in person through domain-wide delegation, each with the address it acts as, so your own app can show them as already set up. The address comes from the `subject` mapping and Google is not asked. See [accounts with nothing to connect](documentation/app-connections.md#accounts-with-nothing-to-connect).
