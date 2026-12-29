---
type: added
---

`clerkAuth({ appOrigins: ["https://app.example.com"] })` lets your own app on the same Clerk instance show and manage the signed-in person's own personal connections. The new `GET /ui/api/connections` lists them, and `POST /ui/oauth/<id>?return_to=<url>` sends the browser back to the app when consent ends. Shared connections, operator data and agent tokens stay out of reach from an app origin, and a deployment that lists none behaves as before. See [connections in your own app](documentation/app-connections.md).
