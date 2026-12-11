---
type: changed
---

The remote MCP OAuth module leaves the comment policy's pending list, with its comments gone and no change in behavior. Tests now hold the rules those comments stated. Among them:

- a discovery or client registration answer of exactly 131,072 bytes is accepted and one byte more is refused;
- a token answer of exactly 65,536 bytes is accepted and one byte more is refused;
- a flow whose oversized answer the SDK swallows, challenged or unchallenged, still fails with that bound and sends nothing more;
- a failure names the step and host of the request that could not be sent;
- a failure names only an origin the deployment configured or discovery validated, never one carrying a credential the request sent, and withholds a store's error;
- a refused registration states its OAuth error only when the code is a registered one;
- a code exchange its caller abandons ends with the caller's own reason, minus any SDK payload;
- a transport whose SDK no longer offers the OAuth flow seams is refused before any request;
- an unchallenged start that authorizes without consent reports the connection healthy;
- a callback whose issuer does not match its consent is refused before a transport is built;
- a refused renewal on a reused connection latches it, so the next write sends nothing.

`src/connectors/remote-mcp/connection.ts` stays pending.
