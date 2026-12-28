# Downloading a stored result

A result over its cap is stored for 15 minutes and read
[in pages](./meta-tools.md#paging-with-connectaresult). When it is a file or a
large export, paging puts bytes in the model's context that nobody reads.
With downloads on, an agent asks for a link and saves the result with `curl`.
This is off by default. [All agent routes](./README.md) are in the index.

- [Save a result](#save-a-result), for an agent using an endpoint
- [Turn it on](#turn-it-on), for the deployment's operator
- [Behind Cloudflare Access](#behind-cloudflare-access)
- [What a leaked link exposes](#what-a-leaked-link-exposes)
- [Contract](#contract)

## Save a result

`download_result` is listed on every endpoint of a deployment that enables it,
read-only and native ones included.

| Argument   | Meaning                                                                                         |
| ---------- | ----------------------------------------------------------------------------------------------- |
| `resultId` | The `resultId` from a truncated result or program return.                                       |
| `field`    | A JSON Pointer (RFC 6901) to one string in a JSON result: `/0/data`. `""` is the result itself. |
| `base64`   | `true` decodes the value, so a base64 file is saved as the file.                                |

It returns `{ url, expiresAt, bytes }`. Then:

```sh
curl -fsS --retry 2 --retry-all-errors -o report.pdf '<url>'
```

Check that the file has `bytes` bytes. The link needs no sign-in header. Treat
it as a password: do not share it, log it or put it in a file.

A result is stored as text. A tool that returned an object, an array or a
string is stored as JSON, so a bare string arrives in quotes unless `field` is
`""`. A remote MCP tool's single text block is stored as that text.

`base64` decodes exactly one unbroken value, standard or URL-safe. Line breaks,
a `data:` prefix or text around it are refused with `invalid_args`: download the
value without `base64` and decode the file. Selecting or decoding needs the
whole result in memory, so it is refused for a result over 16 MiB, and answers
`unavailable` with `retryable: true` while other downloads use that memory.

| Error code               | What to do                                                                   |
| ------------------------ | ---------------------------------------------------------------------------- |
| `not_found`              | The result is unknown, expired, not yours, or its connector is out of reach. |
| `invalid_args`           | Fix `field` or `base64` as the message says.                                 |
| `unsupported_capability` | The connector needs your own sign-in on every request. Page the result.      |
| `unavailable`            | Storage or memory is busy. Try again.                                        |

A link that answers 404 is used, expired or revoked. Ask for a new one while
the result is still stored. Never repeat a write to get its output again.

Programs cannot make a link: `connecta` has no function for it, and
`connecta.call` has no address for it. Return the `resultId`, then call the tool.

## Turn it on

```ts
createConnecta({
  // …
  publicUrl: "https://connecta.example.com",
  results: { downloads: true },
});
```

`publicUrl` must be `https`, or `http` on a loopback host for local work;
anything else refuses construction. Clients see the new tool the next time they
list tools. Deployments that leave it off list no tool and serve no route.

- A result must fit `results.maxStashBytes`, 8 MiB of stored base64 by default,
  shared by every caller. That is about 6 MB of result, or a 4.5 MB file that a
  tool returned as base64. Raise it for larger files.
- Let `GET /download/*` through every proxy that asks for a sign-in, and only
  that path. Do not cache it.
- The token is in the URL path. Keep `/download/*` out of access logs, or keep
  only the path's first segment, in every proxy, CDN and log drain. Connecta
  itself never logs it.
- Put an ingress rate limit on `/download/*` as on
  [other public paths](./auth.md#authentication-capacity-and-ingress-limiting).
- A client's sandbox needs network access to the host in `publicUrl`.

To turn it off, remove the option and redeploy. Every link stops at once.

## Behind Cloudflare Access

The agent's shell holds no Access session, so Access would refuse the link. Add
a public `<host>/download/*` destination to the self-hosted application that
already bypasses `/agent/*`, or create one with a single Everyone Bypass policy:

```json
{
  "type": "self_hosted",
  "name": "connecta downloads",
  "destinations": [{ "type": "public", "uri": "connecta.example.com/download/*" }],
  "policies": [{ "name": "downloads bypass", "decision": "bypass", "include": [{ "everyone": {} }] }]
}
```

Keep the Worker-level application for everything else. The rules in
[Agent endpoints behind Cloudflare Access](./deploying.md#agent-endpoints-behind-cloudflare-access)
apply here too. To verify, `curl -i https://<host>/download/x` must answer 404
with the body `Not found.`, and `curl -i https://<host>/mcp` must still get
Access's refusal. Connecta ignores any Access identity on this path.

## What a leaked link exposes

Whoever has the URL can fetch that one stored value, or the one field it was
made for, until the first of: five minutes, the result's own expiry, or one
complete download. It is the same redacted text paging shows, never the
downstream's original answer.

It gives nothing else: no other result or field, no list, no longer lifetime,
no tool call, no credential. The caller's identity is not in it.

- If someone else completes the download first, the caller's own attempt gets a 404. Treat an unexpected 404 as a possible leak.
- To stop agent links early, rotate or revoke the agent's token, or remove its
  pool membership or the connector. A person's link stops when their pool
  membership or the connector goes; signing out does not stop it.
- A link made with a Vercel workload token stops when the agent is no longer
  declared or pooled, not when that short-lived token expires.

## Contract

**Link.** `<publicUrl>/download/<token>`, with 256 random bits in the token.
Storage holds its SHA-256, the caller's identity and the selection, never the
token. A link lasts five minutes, or until the result expires if that is
sooner.

**Who can make one.** The caller the result belongs to, at the same endpoint
and pool, while they can still read every connector behind it: the checks
paging makes, run before the link is stored.

**Every fetch checks again**, against the running configuration: the provider
that admitted the caller is still configured, the agent is still declared and
its token is the same issued one, the pool is unchanged, and every connector
and tool behind the result is still granted. A read-only endpoint cannot
download a write's output.

**Use.** One complete download. A link accepts up to five starts, so a dropped
transfer can begin again from the first byte; ranges are not supported. The link
is used up just before the last part is sent. If the connection drops after
that, ask for a new link. Of two transfers at once, one completes and the other
breaks off. A transfer has two minutes, or `admission.requests.maxDurationMs`
when that is shorter, and holds one request permit.

**Incomplete transfers fail.** The response states its length, and a missing
part breaks the connection, so `curl` reports an error rather than saving a
short file.

**Requests.** `GET` only. Every other method answers 405, and a request marked
as a prefetch answers 404; neither uses the link. Unknown, malformed, used,
expired and revoked links get the same 404. 503 means capacity or storage is
unavailable, with `Retry-After` when known.

**Response.** `application/octet-stream` as an attachment named `result.txt`,
or `result.bin` when decoded, with `X-Content-Type-Options: nosniff`,
`Cache-Control: no-store`, `Referrer-Policy: no-referrer`, a
`Content-Security-Policy` that allows nothing, and no CORS headers. The name
and type never come from the downstream.

**Redaction.** A download is made from the stored text, after
[output redaction](./auth.md#output-redaction-limits). That redaction already
looks inside one layer of unbroken base64, which is why only that form is
decoded. A value redaction replaced no longer decodes and is refused.

**Activity.** With [operation history](./operator-ui.md#opt-in-to-operation-history)
on, `link` records a request for a link and `download` a transfer, attributed to
the caller who made the link, with the outcome and, once complete, the bytes. No
token, URL, field, or result id is recorded.
