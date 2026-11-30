---
type: changed
---

Access assertion, Vercel workload and Google ID-token verification now run on `@zackbart/edge-auth`, a new dependency-free package published from this repository (moved from `@seraphim/edge-auth` 0.1.2; first npm release 0.2.0). Core depends on its exact version. Connecta keeps its own documented key cache, admission statuses and identity rules; verification becomes stricter in a few places: an expired Access assertion, Vercel token or Google ID token gets no 30-second leeway on `exp` (`iat` and `nbf` keep it); a token with a `b64` header, or an `aud` list with an empty or non-string entry, is refused; a key set with two usable keys under one `kid` fails to load; and a key set no longer fails as a whole for one undersized or malformed key, which is skipped instead, while keys with a modulus over 4096 bits are skipped.
