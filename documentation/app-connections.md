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

### Let maintainers manage shared connections there

For an app only your own staff use, also list its origin in
`sharedAppOrigins`, which must repeat an entry of `appOrigins`:

```ts
appOrigins: ["https://app.example.com", "https://staff.example.com"],
sharedAppOrigins: ["https://staff.example.com"],
```

From that origin a maintainer can also connect, disconnect and replace the
deployment's shared connections. Everyone else keeps to their own personal
ones, and no other operator route opens. Leave customer-facing apps out.

### Send requests from the app's server

An app whose sign-in token isn't readable in the browser, such as one behind
Cloudflare Access, calls these routes from its own server instead: over a
service binding on Workers, with `Origin` set to its listed origin and the
person's token as the Bearer. The app's server must verify that person first,
refuse cross-origin writes, and never send a token of its own.

The provider has to accept that token. `cloudflareAccessAuth` takes no app
tokens, so use a custom [`InboundAuth`](./auth.md#credential-recognition-and-admission)
that sets `appOrigins`. While `appRequestOrigin(request, appOrigins)` from
`@zackbart/connecta` names an origin, it recognizes the Bearer and verifies it
for that app's Access audience and no other. Check that in `authorize` too, and
refuse the app's token whenever no origin is named: a Bearer no provider
recognizes still reaches the first one's `authorize`, so a check only in
`recognizesCredential` would admit it on `/mcp`. The provider needs
`interactiveOperator: true`, and each success a nonempty `userId`, or the routes
answer 403. Return the same principal for a person as for their direct
sign-in: consent finishes on the deployment's own pages, under that sign-in.

## Routes

| Request                                             | Does                                                                                                                                                                                                    |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /ui/api/connections`                           | Lists the person's own personal connectors, their [delegated accounts](#accounts-with-nothing-to-connect), and the `shared` ones they may manage, as `OperatorConnections` from `@zackbart/connecta/ui` |
| `POST /ui/oauth/<id>?mode=continue&return_to=<url>` | Answers `{ state, authorizationUrl }`; navigate the browser there. `mode=restart` replaces the grant                                                                                                    |
| `DELETE /ui/oauth/<id>`                             | Disconnects                                                                                                                                                                                             |
| `PUT`, `DELETE /ui/credentials/<id>`, `POST …/test` | Saves, clears and tests a credential, as the [contract](./operator-ui.md#operator-data-contract) states                                                                                                 |

Offer only the actions in each connector's `manage.actions`. A maintainer sees
their own personal connectors too, with `pools: []`. Both kinds of person get
the private 404 or 403 the member page would give them.

`shared` holds the shared connectors with a connection or credential slot, for
a maintainer on the deployment's own pages or on a `sharedAppOrigins` app, and
is empty for everyone else. Each has the same fields as a personal one, with
the deployment's one state in `connection`. Changing it changes it for everyone
who uses that connector, so say so first. A disconnect drops the current grant
at once. `mode=restart` drops it when the person opens the returned link, not
when the app asks for it; with `manage.reconnectKeepsGrant` the grant keeps
working until a new sign-in is accepted. From any other app origin a shared connector
answers 403 even to a maintainer.

A credential whose `manage` has `testable` can be tried before it is stored:
send `verify: "test"` with the `PUT`.

From an app origin, every other operator route refuses the app's session with 401. That refusal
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
