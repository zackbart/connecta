# Connections in your own app

Use this guide to let people connect their own accounts from an app you
already run, instead of the [member page](./operator-ui.md#use-the-member-page).
[All agent routes](./README.md) are in the index.

## Set it up

The app and the deployment must use the same Clerk instance, and the
deployment needs `operatorUi()`, a [vault](./auth.md#connect-a-shared-credential)
and at least one [`authScope: "personal"`](./auth.md#shared-and-personal-auth)
connector in the person's pool.

1. List the app's exact origin, never the deployment's own. It must be HTTPS,
   or HTTP on loopback:

   ```ts
   clerkAuth({ publishableKey, secretKey,
     publicUrl: "https://connecta.example.com",
     appOrigins: ["https://app.example.com"] });
   ```

2. From the app, send the signed-in person's Clerk session token with each
   request: `Authorization: Bearer <await session.getToken()>`. Do not send
   cookies (`credentials: "omit"`).

An app origin is trusted to act for whoever is signed in to it: list only apps
you control. It changes who may call the routes below, never what a person may
manage.

## Routes

| Request                                             | Does                                                                                                                                                                 |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /ui/api/connections`                           | Lists the person's own personal connectors, and their [delegated accounts](#accounts-with-nothing-to-connect), as `OperatorConnections` from `@zackbart/connecta/ui` |
| `POST /ui/oauth/<id>?mode=continue&return_to=<url>` | Answers `{ state, authorizationUrl }`; navigate the browser there. `mode=restart` replaces the grant                                                                 |
| `DELETE /ui/oauth/<id>`                             | Disconnects                                                                                                                                                          |
| `PUT`, `DELETE /ui/credentials/<id>`, `POST …/test` | Saves, clears and tests a credential, as the [contract](./operator-ui.md#operator-data-contract) states                                                              |

Offer only the actions in each connector's `manage.actions`. A maintainer sees
their own personal connectors too, with `pools: []`. Both kinds of person get
the private 404 or 403 the member page would give them.

From an app origin, a shared connector answers 403 even to a maintainer, and
every other operator route refuses the app's session with 401. That refusal
reads the session's `azp`, which Clerk sets on every browser session; a token
minted without one through Clerk's Backend API is not an app session and
follows [the ordinary rules](./auth.md). So do requests without the listed
`Origin` and an explicit Bearer: a cross-origin one is 403.

## Accounts with nothing to connect

`delegated` in the `GET /ui/api/connections` reply lists the Google Workspace
connectors that act as the person through
[domain-wide delegation](./providers.md#delegation-mode), as
`{ id, title, account }`. `account` is the address the `subject` mapping gives
that person. They have no grant and nothing to connect or disconnect, so show
them as already set up. The products of one `googleAccount()` with a `title`
share it and the address: group them into one row. Without a `title`, each has
its product's name.

The address comes from your configuration, and Google is not asked: it says
whose account a call would open, not that Google accepts it. A connector the
person can't reach, one with a fixed `subject`, one whose mapping has no
address for them, and one whose mapping fails or takes over five seconds are all
left out. A failure is logged as `workspace account lookup failed`. Connectors
that share a mapping function share one lookup.

## Returning to the app

`return_to` must be an absolute HTTP(S) URL, without a fragment or credentials,
on the origin sending the request, and at most 1,024 characters once
normalized; anything else is 400. It is signed into the connect link and checked again against `appOrigins`
when the link is used and when consent ends.

Consent still passes through the deployment's `/connect/<id>` and
`/oauth/callback/<id>`, which need the same person signed in to Clerk in that
browser. The browser then returns to `return_to` with `connection=<id>` and
`connection_result`:

- `connected`
- `denied`: the person declined
- `start_failed`, `provider_error`, `exchange_failed`, `handoff_failed`: try again
- `account_not_allowed`, `account_not_listed`, `account_unverified`:
  [allowed accounts](./auth.md#allowed-accounts-on-api-oauth) refused it

Treat the result as a hint for a message and re-read
`GET /ui/api/connections` for the state. An expired or used link, another
signed-in person, or a callback that matches no flow stays on Connecta's own
error page and never reaches the app.
